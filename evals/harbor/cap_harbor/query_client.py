"""Controlled query v1. The trusted reader checks every request outside this Sandbox.

python3 query.py --tables
python3 query.py --columns catalog.schema.table
python3 query.py "SELECT ... FROM catalog.schema.table WHERE ... LIMIT 20"

Use one read-only query against the assigned objects. Common aggregates, joins,
CTEs and metric-view MEASURE expressions are supported. Results are bounded to
100 rows. For column names use --columns. There is no direct SQL credential.
"""

import fcntl
import json
import os
from pathlib import Path
import sys
import time
import uuid

FOLDER = Path("/tmp/studio-query")


def _request(operation, text):
    # Serialize concurrent shell calls. The Job treats this entire side of
    # the channel as untrusted and binds identity and targets independently.
    if len(json.dumps(text)) > 12000:
        sys.exit("Use a shorter query.")
    with (FOLDER / "client.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        request_id = uuid.uuid4().hex
        waiting = FOLDER / "request"
        response = FOLDER / request_id
        temp = FOLDER / ("request-" + request_id)
        with temp.open("x") as stream:
            json.dump({"id": request_id, "op": operation, "text": text}, stream)
        try:
            os.link(temp, waiting)
        finally:
            temp.unlink()
        for _ in range(650):  # Longer than the Job's own limits, so its answer always arrives first.
            try:
                body = response.read_bytes()
            except FileNotFoundError:
                time.sleep(0.2)
                continue
            response.unlink()
            answer = json.loads(body)
            if answer.get("id") != request_id:
                break
            if "error" in answer:
                sys.exit(answer["error"])
            return answer["data"]
        sys.exit("The controlled query did not finish. Check the trial status.")


def query(statement):
    return _request("select", statement)


def main(args):
    if args in ([], ["-h"], ["--help"]):
        print(__doc__)
    elif args == ["--tables"]:
        print(json.dumps(json.loads(Path("/tmp/studio-source.json").read_bytes())["tables"]))
    elif args == ["--check"]:
        if _request("check", "") != "verified":
            sys.exit(1)
        print("verified")
    elif len(args) == 2 and args[0] == "--columns":
        print(json.dumps(_request("columns", args[1])))
    elif len(args) == 1:
        print(json.dumps(query(args[0])))
    else:
        sys.exit("Use --help for controlled query options.")


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Exception:
        sys.exit("Controlled query unavailable. Check the arguments and the assigned source.")
