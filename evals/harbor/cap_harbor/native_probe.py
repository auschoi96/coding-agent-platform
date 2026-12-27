"""Standard-library-only checks run inside a trial before the harness starts.

Only fixed markers leave the Sandbox. Never import the measured distribution,
follow redirects, or print API responses or exception details. Only domain
access checks may invoke a tool, and only to list domain metadata.
"""

import hashlib
import http.client
import importlib.metadata
import json
import re
import sys
import time
import unicodedata


_ACCESS_PATH = "/ai-gateway/mcp-services/system.ai.genie_one_mcp"
_ACCESS_TOOLS = "ontology_get_asset_info,ontology_list_domains,ontology_search"
_HOST = re.compile(r"(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}")
_DOMAIN_PAGE_SIZE = 100
_MAX_DOMAIN_PAGES = 8


def check_package(pin, absent):
    name, version = pin.split("==")
    found = list(importlib.metadata.distributions(name=name))
    if absent:
        return not found
    if len(found) != 1:
        return False
    metadata = found[0].metadata
    return (re.sub(r"[-_.]+", "-", metadata["Name"]).lower() == name
            and metadata.get_all("Version") == [version])


def _unique_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError
    return obj


def _invalid_constant(_):
    raise ValueError


def rpc_result(response, request_id, *, access=False):
    if response.status != 200:
        raise ValueError
    # Access decisions must not depend on which duplicate key a decoder keeps.
    options = {"object_pairs_hook": _unique_object, "parse_constant": _invalid_constant} if access else {}
    media = response.getheader("Content-Type", "").split(";")[0].strip()
    limit = 2 * 1024 * 1024
    if media == "application/json":
        data = response.read(limit + 1)
        if len(data) > limit:
            raise ValueError
        doc = json.loads(data, **options)
    elif media == "text/event-stream":
        # A Streamable HTTP server may keep the stream open after its JSON-RPC reply.
        parts = []
        while limit > 0:
            line = response.readline(limit + 1)
            limit -= len(line)
            if not line or limit < 0:
                raise ValueError
            if line.startswith(b"data:"):
                parts.append(line[5:].strip())
            if not line.strip() and parts:
                doc = json.loads(b"\n".join(parts), **options)
                if "id" in doc:
                    break
                parts.clear()
        else:
            raise ValueError
    else:
        raise ValueError
    if doc.get("jsonrpc") != "2.0" or doc.get("id") != request_id or "error" in doc:
        raise ValueError
    if access and (type(doc["id"]) is not int or doc.keys() != {"jsonrpc", "id", "result"}
                   or not isinstance(doc["result"], dict)):
        raise ValueError
    return doc["result"]


def check_tools(host, path, required, auth):
    return bool(_tool_session(host, path, required, auth))


def _tool_session(host, path, required, auth, *, access=False):
    """Allow one fresh handshake after a transient transport failure, inside the original Sandbox timeout."""
    try:
        return _discover_tools(host, path, required, auth, access=access)
    except (TimeoutError, ConnectionResetError, http.client.RemoteDisconnected, _Unavailable):
        # Only discovery is repeated. Never retry a tool invocation, denial,
        # malformed response, missing tool, or a server-directed backoff here.
        time.sleep(1)
        return _discover_tools(host, path, required, auth, access=access)


class _Unavailable(Exception):
    pass


def _discover_tools(host, path, required, auth, *, access=False):
    if not auth or not re.fullmatch(r"[A-Za-z0-9.-]+", host):
        return None
    headers = {"Authorization": "Bearer " + auth, "Content-Type": "application/json",
               "Accept": "application/json, text/event-stream"}

    def post(method, params, request_id=None):
        body = {"jsonrpc": "2.0", "method": method, "params": params}
        if request_id is not None:
            body["id"] = request_id
        conn = http.client.HTTPSConnection(host, timeout=5)
        try:
            conn.request("POST", path, json.dumps(body), headers)
            with conn.getresponse() as response:
                if response.status in (502, 503, 504) and response.getheader("Retry-After") is None:
                    raise _Unavailable
                if request_id is None:
                    # Unity Gateway acknowledges notifications with 204 No Content.
                    # Only this one-way message accepts it. Both JSON-RPC replies
                    # must still have status 200 and matching IDs.
                    if response.status not in (202, 204):
                        raise ValueError
                    return
                result = rpc_result(response, request_id, access=access)
                if method == "initialize" and (session := response.getheader("Mcp-Session-Id")):
                    headers["Mcp-Session-Id"] = session
                return result
        finally:
            conn.close()

    init = post("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                               "clientInfo": {"name": "harbor", "version": "1"}}, 1)
    if init.get("protocolVersion") not in ("2025-03-26", "2025-06-18", "2025-11-25"):
        if access:
            raise ValueError
        return None
    headers["MCP-Protocol-Version"] = init["protocolVersion"]
    post("notifications/initialized", {})
    remaining = set(required)
    params = {}
    cursors = set()
    for request_id in range(2, 10):
        result = post("tools/list", params, request_id)
        if access and (result.keys() - {"tools", "nextCursor", "_meta"} or not isinstance(result["tools"], list)):
            raise ValueError
        for tool in result["tools"]:
            if access and (not isinstance(tool["name"], str) or not tool["name"].strip()):
                raise ValueError
            remaining.discard(tool["name"])
        cursor = result.get("nextCursor")
        if access and "nextCursor" in result:
            if not isinstance(cursor, str) or not cursor.strip() or cursor in cursors:
                raise ValueError
            cursors.add(cursor)
        # A general service check still requires a discoverable tool. A
        # successful handshake with an empty catalog is insufficient.
        if not remaining and (required or result["tools"]):
            return post, request_id + 1
        if not isinstance(cursor, str) or not cursor:
            return None
        params = {"cursor": cursor}
    if access:
        raise ValueError
    return None


def _domain_access(post, request_id, scope):
    """Only a complete list can prove a unique match or absence."""
    arguments = {"page_size": _DOMAIN_PAGE_SIZE}
    seen = set()
    identities = set()
    matched = 0
    for offset in range(_MAX_DOMAIN_PAGES):
        result = post("tools/call", {"name": "ontology_list_domains", "arguments": arguments},
                      request_id + offset)
        if result.get("isError") is not False or result.keys() - {"isError", "structuredContent", "content", "_meta"}:
            raise ValueError
        page = result["structuredContent"]
        if not isinstance(page, dict) or page.keys() - {"domains", "next_page_token"}:
            raise ValueError
        domains = page["domains"]
        if not isinstance(domains, list) or len(domains) > _DOMAIN_PAGE_SIZE:
            raise ValueError
        for domain in domains:
            if (not isinstance(domain, dict) or domain.keys() - {"name", "display_name", "description"}
                    or not isinstance(domain["name"], str) or not domain["name"].strip()
                    or not isinstance(domain.get("description", ""), str)):
                raise ValueError
            if domain["name"] in identities:
                raise ValueError
            identities.add(domain["name"])
            display = unicodedata.normalize("NFKC", domain["display_name"]).strip().lower()
            if not display:
                raise ValueError
            if hashlib.sha256(display.encode("utf-8")).hexdigest() == scope:
                matched += 1
        if "next_page_token" not in page:
            if matched > 1:
                return "ambiguous_domain"
            return "verified" if matched else "domain_not_visible"
        token = page["next_page_token"]
        if not isinstance(token, str) or not token.strip() or token in seen:
            raise ValueError
        seen.add(token)
        arguments["page_token"] = token
    raise ValueError


def check_access(host, path, required, scope, *, auth):
    if (len(host) > 253 or not _HOST.fullmatch(host) or path != _ACCESS_PATH or required != _ACCESS_TOOLS
            or not re.fullmatch(r"[!-~]+", auth)
            or (scope != "tools" and not re.fullmatch(r"[0-9a-f]{64}", scope))):
        raise ValueError
    session = _tool_session(host, path, required.split(","), auth, access=True)
    if not session:
        return "tools_unavailable"
    if scope == "tools":
        return "verified"
    # Keep tools/call outside the discovery retry boundary.
    return _domain_access(*session, scope)


def check_services(host, services, *, auth):
    """Discover managed tools only. No server-provided URL or tool arguments are accepted."""
    if (len(host) > 253 or not _HOST.fullmatch(host) or not re.fullmatch(r"[!-~]+", auth)
            or not 1 <= len(services) <= 32 or len(set(services)) != len(services)
            or any(not re.fullmatch(r"[A-Za-z0-9_]{1,255}(?:\.[A-Za-z0-9_]{1,255}){2}", name) for name in services)):
        raise ValueError
    from concurrent.futures import ThreadPoolExecutor

    deadline = time.monotonic() + 35  # The Sandbox enforces a 40-second command limit.
    def discover(name):
        if time.monotonic() >= deadline:
            return False
        return bool(_tool_session(host, "/ai-gateway/mcp-services/" + name, [], auth, access=True))

    with ThreadPoolExecutor(max_workers=4) as pool:
        for start in range(0, len(services), 4):
            if not all(pool.map(discover, services[start:start + 4])) or time.monotonic() >= deadline:
                return "tools_unavailable"
    return "verified"


if __name__ == "__main__":
    if sys.argv[1:2] in (["access"], ["services"]):
        try:
            if sys.argv[1] == "services":
                marker = check_services(sys.argv[2], sys.argv[3:], auth=sys.stdin.read().strip())
            else:
                marker = check_access(*sys.argv[2:], auth=sys.stdin.read().strip())
        except Exception:
            marker = "unavailable"
        print(marker)
        sys.exit(0 if marker == "verified" else 1)
    try:
        if sys.argv[1] == "ontology":
            ok = check_tools(sys.argv[2], sys.argv[3], sys.argv[4].split(","), sys.stdin.read().strip())
        else:
            ok = check_package(sys.argv[2], sys.argv[1] == "absent")
    except Exception:
        ok = False
    if not ok:
        sys.exit(1)
    print("verified")
