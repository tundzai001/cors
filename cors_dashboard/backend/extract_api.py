import ast
from pathlib import Path

backend_dir = Path(__file__).resolve().parent
app_dir = backend_dir / 'app'

files_to_parse = [app_dir / 'main.py', *sorted((app_dir / 'routers').glob('*.py'))]

apis = []

for filepath in files_to_parse:
    source = filepath.read_text(encoding='utf-8')
    
    try:
        tree = ast.parse(source)
        for node in ast.walk(tree):
            if isinstance(node, ast.AsyncFunctionDef) or isinstance(node, ast.FunctionDef):
                for dec in node.decorator_list:
                    if isinstance(dec, ast.Call) and getattr(dec.func, 'attr', None) in ['get', 'post', 'put', 'delete', 'patch', 'websocket']:
                        method = dec.func.attr.upper()
                        path = ''
                        if dec.args and isinstance(dec.args[0], ast.Constant):
                            path = dec.args[0].value
                        
                        docstring = ast.get_docstring(node) or ''
                        docstring = docstring.strip().split('\n')[0] if docstring else ''
                        
                        auth_dep = ''
                        for arg in node.args.args + node.args.kwonlyargs:
                            if arg.arg == 'current_user':
                                auth_dep = 'Requires Authentication'
                                
                        apis.append({
                            'file': filepath.name,
                            'method': method,
                            'path': path,
                            'func': node.name,
                            'doc': docstring,
                            'auth': auth_dep
                        })
    except Exception as e:
        print(f'Error parsing {filepath}: {e}')

output = '# CORS Backend API Documentation\n\n'
for api in sorted(apis, key=lambda x: (x['file'], x['path'])):
    output += f'### `{api["method"]}` {api["path"]}\n'
    output += f'- **File**: {api["file"]}\n'
    output += f'- **Function**: `{api["func"]}`\n'
    if api['auth']:
        output += f'- **Auth**: {api["auth"]}\n'
    if api['doc']:
        output += f'- **Description**: {api["doc"]}\n'
    output += '\n'

output_path = backend_dir / 'api_docs.md'
output_path.write_text(output, encoding='utf-8')
print(f'API documentation generated at {output_path}')
