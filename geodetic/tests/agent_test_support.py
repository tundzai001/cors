"""Helpers for executing isolated agent functions with their local dependencies."""
import ast
import builtins
from dataclasses import dataclass, field


def load_agent(names, scope, source):
    """Load requested top-level definitions and any internal dependencies."""
    scope.setdefault("dataclass", dataclass)
    scope.setdefault("field", field)
    tree = ast.parse(source.read_text())
    definitions = {}
    literal_assignments = {}

    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            definitions[node.name] = node
        elif isinstance(node, (ast.Assign, ast.AnnAssign)):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            value = node.value
            if value is None:
                continue
            try:
                ast.literal_eval(value)
            except (ValueError, TypeError):
                continue
            for target in targets:
                if isinstance(target, ast.Name):
                    literal_assignments[target.id] = node

    selected = set(names)
    missing = selected - definitions.keys() - literal_assignments.keys()
    if missing:
        raise AssertionError(f"Agent definitions not found: {sorted(missing)}")

    available = set(scope)
    available.update(dir(builtins))
    while True:
        nodes = [definitions[name] for name in selected if name in definitions]
        references = {
            child.id
            for node in nodes
            for child in ast.walk(node)
            if isinstance(child, ast.Name) and isinstance(child.ctx, ast.Load)
        }
        dependencies = references - available - selected
        additions = dependencies & (definitions.keys() | literal_assignments.keys())
        if not additions:
            break
        selected.update(additions)

    selected_nodes = {
        definitions.get(name, literal_assignments.get(name)) for name in selected
    }
    ordered_nodes = [node for node in tree.body if node in selected_nodes]
    exec(compile(ast.Module(body=ordered_nodes, type_ignores=[]), str(source), "exec"), scope)
    return scope
