"""Static imports of the Python modules shipped in the Chromium container."""
import ast
from graphlib import TopologicalSorter
from importlib.util import find_spec
import json
from pathlib import Path
import subprocess
import sys


def local_imports(path: Path, modules: set[str]) -> set[str]:
    names = set()
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"), filename=str(path))):
        if isinstance(node, ast.Import):
            names.update(alias.name.partition(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            names.add(node.module.partition(".")[0])
    return names & modules


def production_graph() -> dict[str, set[str]]:
    # Dockerfile.test puts tests in /workspace/container and the application in /app.
    spec = find_spec("cqu_login_cdp")
    assert spec and spec.origin, "container login module is missing"
    files = {
        path.stem: path for path in Path(spec.origin).parent.glob("*.py")
        if not path.stem.startswith("test_")
    }
    assert {"server", "cqu_login", "cqu_login_shared", "cqu_timetable_shared"} <= files.keys()
    return {name: local_imports(path, set(files)) for name, path in files.items()}


def test_container_import_graph_has_no_cycles():
    # CycleError includes an example path if a module is reached again.
    list(TopologicalSorter(production_graph()).static_order())


def test_login_cli_and_async_entry_point():
    from inspect import iscoroutinefunction
    import cqu_login

    assert iscoroutinefunction(cqu_login.run_login)
    result = subprocess.run(
        [sys.executable, cqu_login.__file__, "--help"],
        capture_output=True, text=True, timeout=30, check=True,
    )
    for option in ("--username", "--method {mail}", "--service", "--out", "--code-file"):
        assert option in result.stdout


if __name__ == "__main__":
    print(json.dumps({name: sorted(targets) for name, targets in production_graph().items()}, sort_keys=True, indent=2))
