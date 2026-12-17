"""Standard-library-only checks run inside a trial before the harness starts.

Only fixed success markers leave the Sandbox. Never import the measured distribution,
follow redirects, call MCP tools, or print API responses or exception details.
"""

import http.client
import importlib.metadata
import json
import re
import sys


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


def rpc_result(response, request_id):
    if response.status != 200:
        raise ValueError
    media = response.getheader("Content-Type", "").split(";")[0].strip()
    limit = 2 * 1024 * 1024
    if media == "application/json":
        data = response.read(limit + 1)
        if len(data) > limit:
            raise ValueError
        doc = json.loads(data)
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
                doc = json.loads(b"\n".join(parts))
                if "id" in doc:
                    break
                parts.clear()
        else:
            raise ValueError
    else:
        raise ValueError
    if doc.get("jsonrpc") != "2.0" or doc.get("id") != request_id or "error" in doc:
        raise ValueError
    return doc["result"]


def check_tools(host, path, required, auth):
    if not auth or not re.fullmatch(r"[A-Za-z0-9.-]+", host):
        return False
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
                if request_id is None:
                    if response.status != 202:
                        raise ValueError
                    return
                result = rpc_result(response, request_id)
                if method == "initialize" and (session := response.getheader("Mcp-Session-Id")):
                    headers["Mcp-Session-Id"] = session
                return result
        finally:
            conn.close()

    init = post("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                               "clientInfo": {"name": "harbor", "version": "1"}}, 1)
    if init.get("protocolVersion") not in ("2025-03-26", "2025-06-18", "2025-11-25"):
        return False
    headers["MCP-Protocol-Version"] = init["protocolVersion"]
    post("notifications/initialized", {})
    remaining = set(required)
    params = {}
    for request_id in range(2, 10):
        result = post("tools/list", params, request_id)
        for tool in result["tools"]:
            remaining.discard(tool["name"])
        if not remaining:
            return True
        cursor = result.get("nextCursor")
        if not isinstance(cursor, str) or not cursor:
            return False
        params = {"cursor": cursor}
    return False


if __name__ == "__main__":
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
