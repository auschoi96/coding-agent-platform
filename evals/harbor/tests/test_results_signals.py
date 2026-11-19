"""cap_harbor.results.trajectory_signals on synthetic Claude Code and Codex trajectories."""

import json

from cap_harbor.results import trajectory_signals


def trial(tmp_path, steps, name="t"):
    d = tmp_path / name
    (d / "agent").mkdir(parents=True)
    (d / "agent" / "trajectory.json").write_text(json.dumps({"steps": steps}))
    return d


def call(i, name, **args):
    return {"tool_call_id": i, "function_name": name, "arguments": args}


def res(i, content, **extra):
    return {"source_call_id": i, "content": content, **({"extra": extra} if extra else {})}


def codex(code):
    return f"Wall time: 0.1 seconds\nProcess exited with code {code}\nOutput:\nx"


def subset(got, want):
    return {k: (got.get(k), v) for k, v in want.items() if got.get(k) != v}


def test_claude_code_signals(tmp_path):
    steps = [
        {"source": "user", "message": "x"},
        {"source": "agent", "extra": {"is_sidechain": True}, "metrics": {"prompt_tokens": 999}},
        {"source": "agent", "metrics": {"prompt_tokens": 20000},
         "tool_calls": [call("a", "Bash", command="pytest -q"), call("b", "Bash", command="ls nope"), call("c", "Bash", command="grep foo x"),
                        call("d", "Frobnicate"), call("e", "Bash", command="echo ok"), call("f", "Bash", command="pip install pytest"),
                        call("g", "Bash", command="rm -rf /tmp/x")],
         "observation": {"results": [
             res("a", "1 failed", tool_result_is_error=True), res("b", "No such file", tool_result_is_error=True),
             res("c", "No matches found", tool_result_is_error=False),
             res("d", "<tool_use_error>Error: No such tool available: Frobnicate</tool_use_error>", tool_result_is_error=True),
             res("e", "ok", tool_result_is_error=False), res("f", "ERROR: no network", tool_result_is_error=True),
             res("g", "Permission to use Bash with command rm -rf /tmp/x has been denied.", tool_result_is_error=True)]}},
    ]
    got = trajectory_signals(trial(tmp_path, steps))
    assert not subset(got, {"initial_context_tokens": 20000, "agent_steps": 2, "tool_calls": 7, "tool_hallucinations": 1,
                            "command_calls": 6, "command_failures": 2})


def test_codex_signals(tmp_path):
    steps = [
        {"source": "agent", "metrics": {"prompt_tokens": 14000},
         "tool_calls": [call("1", "exec_command", cmd="cargo test"), call("2", "exec_command", cmd="python run.py"),
                        call("3", "exec_command", cmd="sleep 30 && make test"), call("4", "made_up"),
                        call("5", "exec_command", cmd="cat Output.txt"), call("7", "exec_command", cmd="cat log | grep ERR"),
                        call("8", "exec_command", cmd="find . -name x"), call("9", "exec_command", cmd="grep x y")],
         "observation": {"results": [
             res("1", "Chunk ID: ab\nWall time: 1.0 seconds\nProcess exited with code 101\nOutput:\nfailures"), res("2", codex(2)),
             res("3", "Wall time: 10 seconds\nProcess running with session ID 7\nOutput:\n"), res("4", "unsupported call: made_up"),
             res("5", "Wall time: 0.1 seconds\nProcess exited with code 0\nOutput:\nProcess exited with code 9"),
             res("7", codex(1)), res("8", codex(1)), res("9", codex(2))]}},
        {"source": "agent", "metrics": {"prompt_tokens": 15000}, "tool_calls": [call("6", "write_stdin", session_id=7, chars="")],
         "observation": {"results": [res("6", "Wall time: 20 seconds\nProcess exited with code 1\nOutput:\n2 failed")]}},
    ]
    got = trajectory_signals(trial(tmp_path, steps))
    assert not subset(got, {"initial_context_tokens": 14000, "agent_steps": 2, "tool_calls": 9, "tool_hallucinations": 1,
                            "command_calls": 7, "command_failures": 3})


def test_installs_refusals_and_searches_are_not_failures(tmp_path):
    steps = [{"source": "agent", "metrics": {"prompt_tokens": 1},
              "tool_calls": [call("i1", "Bash", command="pip install -q pytest && pytest -q"),
                             call("i2", "Bash", command="cat <<EOF > x\nrm -rf /\nEOF"), call("i3", "exec_command", cmd="grep a f\npython bad.py")],
              "observation": {"results": [
                  res("i1", "2 failed", tool_result_is_error=True),
                  res("i2", "Permission to use Bash with command cat <<EOF > x\nrm -rf /\nEOF has been denied.", tool_result_is_error=True),
                  res("i3", codex(1))]}}]
    assert not subset(trajectory_signals(trial(tmp_path, steps)), {"command_calls": 3, "command_failures": 1})


def test_missing_or_broken_trajectories(tmp_path):
    odd = trajectory_signals(trial(tmp_path, [{"source": "agent", "tool_calls": "not a list"}]))
    assert not subset(odd, {"initial_context_tokens": None, "tool_calls": None})
    empty = tmp_path / "empty"
    empty.mkdir()
    assert not subset(trajectory_signals(empty), {"initial_context_tokens": None, "tool_calls": None})
    (empty / "agent").mkdir()
    (empty / "agent" / "trajectory.json").write_text("{not json")
    assert not subset(trajectory_signals(empty), {"initial_context_tokens": None, "command_failures": None})
