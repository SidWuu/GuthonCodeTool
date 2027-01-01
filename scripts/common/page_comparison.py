"""Read-only semantic PAGE differences, with native identities across array moves."""
from decimal import Decimal
import json
import re

from common.page_projection import extract_page_scripts, json_pointer, pointer_parts


def member_identity(value, *, native_only=False):
    if not isinstance(value, dict):
        return None
    keys = ('id', 'fieldId', 'guid') if native_only else ('id', 'fieldId', 'guid', 'name')
    for key in keys:
        identity = value.get(key)
        if (isinstance(identity, str) and identity.strip()) or (native_only and type(identity) is int):
            return key + ':' + str(identity)
    return member_identity(value.get('component'), native_only=native_only)


def _array_keys(before, after, *, native_only=False):
    left, right = ([member_identity(value, native_only=native_only) for value in items] for items in (before, after))
    if all(left) and all(right) and len(set(left)) == len(left) and len(set(right)) == len(right):
        return left, right
    return None


def baseline_pointer(before, after, pointer, *, native_only=False):
    """Resolve a current PAGE pointer against the same native node in the baseline."""
    parts = []
    for part in pointer_parts(pointer):
        if isinstance(before, list) and isinstance(after, list):
            index = int(part)
            keys = _array_keys(before, after, native_only=native_only)
            if keys:
                left, right = keys
                if right[index] not in left:
                    return None
                old_index = left.index(right[index])
            elif not native_only and len(before) == len(after):
                old_index = index
            else:
                return None
            parts.append(old_index)
            before, after = before[old_index], after[index]
        elif isinstance(before, dict) and isinstance(after, dict) and part in before:
            parts.append(part)
            before, after = before[part], after[part]
        else:
            return None
    return json_pointer(parts)


def same_json_value(before, after):
    """Ignore object key order while keeping JSON types and exact integers."""
    return (type(before) is type(after) and before == after
            and json.dumps(before, sort_keys=True) == json.dumps(after, sort_keys=True))


_JSON_NUMBERS = (int, float, Decimal)


def same_database_page_value(before, after):
    """Compare JSON numbers by value, preserving other types and integer precision."""
    if type(before) is not type(after):
        return type(before) in _JSON_NUMBERS and type(after) in _JSON_NUMBERS and before == after
    if isinstance(before, dict):
        return before.keys() == after.keys() and all(
            same_database_page_value(value, after[key]) for key, value in before.items()
        )
    if isinstance(before, list):
        return len(before) == len(after) and all(
            same_database_page_value(left, right) for left, right in zip(before, after)
        )
    return before == after


def compare_pages(before, after, *, limit=1000, equal=same_json_value):
    rows, paths, total = [], set(), 0
    def token(key):
        return str(key).replace('~', '~0').replace('/', '~1')
    def caption(value):
        if not isinstance(value, dict):
            return ''
        return next((value[key] for key in ('label', 'disName', 'name', 'fieldId')
                     if isinstance(value.get(key), str) and value[key].strip()), '')
    def emit(kind, old, new, old_path, new_path, label, parent):
        nonlocal total
        total += 1
        paths.add(parent if kind == 'removed' else new_path)
        if len(rows) < limit:
            key = new_path.rsplit('/', 1)[-1]
            code = key.endswith('Script') or key in {'sql', 'superSql'}
            display = lambda value: value if code and isinstance(value, str) else json.dumps(value, ensure_ascii=False, indent=2)
            rows.append({'kind': kind, 'pointer': new_path, 'beforePointer': old_path,
                         'anchor': parent if kind == 'removed' else new_path, 'label': label,
                         'beforeText': '（不存在）' if kind == 'added' else display(old),
                         'afterText': '（已删除）' if kind == 'removed' else display(new)})
    def walk(old, new, old_path, new_path, label='', parent=''):
        if equal(old, new):
            return
        label = caption(new) or caption(old) or label
        if isinstance(old, dict) and isinstance(new, dict):
            for key in dict.fromkeys([*old, *new]):
                left, right = old_path+'/'+token(key), new_path+'/'+token(key)
                name = f'{label} / {key}' if label else key
                if key not in old:
                    emit('added', None, new[key], left, right, name, new_path)
                elif key not in new:
                    emit('removed', old[key], None, left, right, name, new_path)
                else:
                    walk(old[key], new[key], left, right, name, new_path)
        elif isinstance(old, list) and isinstance(new, list):
            keys = _array_keys(old, new)
            if keys:
                left_keys, right_keys = keys
                left_map = {key: i for i, key in enumerate(left_keys)}
                right_map = {key: i for i, key in enumerate(right_keys)}
                common = set(left_keys) & set(right_keys)
                if [k for k in left_keys if k in common] != [k for k in right_keys if k in common]:
                    # Display captions instead of internal button GUIDs in the order summary.
                    emit('order', [caption(v) or f'第 {i+1} 项' for i, v in enumerate(old)],
                         [caption(v) or f'第 {i+1} 项' for i, v in enumerate(new)], old_path, new_path, label+' / 顺序', parent)
                    for key in common:
                        if left_map[key] != right_map[key]:
                            paths.add(new_path+'/'+str(right_map[key]))
                for key in dict.fromkeys([*left_keys, *right_keys]):
                    i, j = left_map.get(key), right_map.get(key)
                    left = old_path+'/'+str(i) if i is not None else old_path
                    right = new_path+'/'+str(j) if j is not None else new_path
                    if i is None:
                        emit('added', None, new[j], left, right, caption(new[j]) or label, new_path)
                    elif j is None:
                        emit('removed', old[i], None, left, right, caption(old[i]) or label, new_path)
                    else:
                        walk(old[i], new[j], left, right, label, new_path)
            elif len(old) == len(new):
                for i, (left, right) in enumerate(zip(old, new)):
                    walk(left, right, old_path+'/'+str(i), new_path+'/'+str(i), label, new_path)
            else:
                # Anonymous/ambiguous arrays are compared as a unit, never paired by guessed identity.
                emit('modified', old, new, old_path, new_path, label+' / 集合', parent)
        else:
            emit('modified', old, new, old_path, new_path, label, parent)
    walk(before, after, '', '')
    return {'rows': rows, 'paths': sorted(paths), 'total': total, 'truncated': total > len(rows)}


def render_page_diff(original, current, *, equal=same_json_value, include_product=False,
                     note='语义内容一致；原文格式或键顺序可能不同，可选择原始源码对比。'):
    """Render semantic changes as Markdown snapshots with decoded, line-oriented scripts."""
    changes = compare_pages(original, current, limit=10000, equal=equal)
    if changes['truncated']:
        raise ValueError('语义变化超过10000项，改用原始源码对比')
    old_scripts = {item.json_pointer: item for item in extract_page_scripts(original, include_empty_inherited=True, include_product=include_product)}
    new_scripts = {item.json_pointer: item for item in extract_page_scripts(current, include_empty_inherited=True, include_product=include_product)}
    left, right = ['# PAGE 可读差异'], ['# PAGE 可读差异']
    labels = {'added': '新增', 'removed': '删除', 'modified': '修改', 'order': '排序'}

    def append(kind, label, pointer, before_text, after_text, language):
        heading = ['', '## ' + labels[kind] + ' · ' + label, '@json-pointer ' + pointer]
        for output, text in ((left, before_text), (right, after_text)):
            if language != 'json':
                text = text.replace('\r\n', '\n').replace('\r', '\n')
            longest = max([2, *[len(part) for part in re.findall(r'`+', text)]])
            fence = '`' * (longest + 1)
            output.extend([*heading, fence + language, text, fence])

    def script_language(script):
        return {'sql': 'sql', 'js': 'javascript', 'vm': 'guthon-gss'}.get(script.script_type, 'guthon-gss')

    for row in changes['rows']:
        old_script = old_scripts.get(row['beforePointer']) if row['kind'] != 'added' else None
        new_script = new_scripts.get(row['pointer']) if row['kind'] != 'removed' else None
        script = new_script or old_script
        before_text = old_script.original_value if old_script else row['beforeText']
        after_text = new_script.original_value if new_script else row['afterText']
        language = script_language(script) if script else (
            'sql' if row['pointer'].rsplit('/', 1)[-1] == 'superSql' else 'json'
        )
        append(row['kind'], row['label'], row['pointer'], before_text, after_text, language)
        # Added/removed containers are one semantic row; expose their scripts as
        # separate readable fragments without guessing identities for arrays.
        if row['kind'] in {'added', 'removed'} and not script:
            scripts = new_scripts if row['kind'] == 'added' else old_scripts
            root = row['pointer'] if row['kind'] == 'added' else row['beforePointer']
            for pointer, fragment in scripts.items():
                if pointer.startswith(root + '/'):
                    append(row['kind'], fragment.display_name, pointer,
                           '（不存在）' if row['kind'] == 'added' else fragment.original_value,
                           fragment.original_value if row['kind'] == 'added' else '（已删除）',
                           script_language(fragment))
        elif row['kind'] == 'modified' and not script:
            # A whole ambiguous collection can change without safe element pairing.
            # Show each side's scripts independently, alongside the original row.
            for side, scripts, root in (('原侧', old_scripts, row['beforePointer']),
                                        ('现侧', new_scripts, row['pointer'])):
                for pointer, fragment in scripts.items():
                    if pointer.startswith(root + '/'):
                        append('modified', side + '脚本（未配对） · ' + fragment.display_name, pointer,
                               fragment.original_value if side == '原侧' else '（未配对）',
                               fragment.original_value if side == '现侧' else '（未配对）',
                               script_language(fragment))
    if not changes['rows']:
        left.append(note)
        right.append(note)
    return '\n'.join(left) + '\n', '\n'.join(right) + '\n', changes['total']
