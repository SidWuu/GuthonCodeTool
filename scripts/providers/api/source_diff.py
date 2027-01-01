"""Bounded, source-hash-bound raw and semantic PAGE comparisons."""
from pathlib import PurePosixPath

from .client import ApiError
from .content import source_name
from .store import ApiStore, digest


def _page_views(before, after, metadata):
    from common.page_comparison import render_page_diff
    from . import native_page
    from .page_source import comparison_model, normalize_saved_model

    models = [normalize_saved_model(comparison_model(value, metadata["pageId"])) for value in (before, after)]
    return render_page_diff(
        *models, equal=native_page._same,
        note="可读内容一致。原文格式、键顺序或平台默认值写法可能不同，可选择原始源码对比。",
    )


def read_diff(workspace, path, *, view='auto', offset=0, max_chars=50000, conflict=False):
    if view not in {'auto', 'raw', 'readable'} or type(offset) is not int or offset < 0 or type(max_chars) is not int or not 1 <= max_chars <= 50000:
        raise ApiError('API_INPUT_INVALID', '差异视图或分页参数无效')
    store = ApiStore(workspace)
    if conflict:
        record = store.conflict(path, include_candidate=False)
        before, after = record['local'], record['remote']
        if digest(after) != record['remoteHash']:
            raise ApiError('API_SOURCE_CHANGED', '冲突的平台原文与版本记录不一致，请重新同步')
        metadata = record['metadata']
        item = {'path': path, 'name': source_name(metadata), 'metadata': metadata, 'content': after}
        versions = {'sourceHash': record['sourceHash'], 'remoteHash': record['remoteHash']}
    else:
        item = store.read(path)
        before, after = store.baseline(path), item['content']
        if digest(before) != item['baseHash']:
            raise ApiError('API_SOURCE_CHANGED', '差异读取期间基线已变化，请重新比较')
        versions = {'sourceHash': item['sourceHash'], 'baseHash': item['baseHash']}
    readable, message, total_changes = False, '', None
    if view != 'raw' and item['metadata'].get('sourceType') == 'page':
        from .index import page_format

        try:
            page_kind = page_format(item)
            if page_kind in {'json', 'native-xml'}:
                before, after, total_changes = _page_views(before, after, item['metadata'])
                readable = True
            elif page_kind == 'unsupported-xml':
                message = 'PAGE 格式不支持可读投影，显示原始源码'
        except (ValueError, TypeError, RecursionError) as error:
            message = 'PAGE 可读投影不可用，显示原始源码：' + str(error)
    suffix = PurePosixPath(path).suffix.lower()
    language = 'markdown' if readable else {'.json': 'json', '.xml': 'xml', '.gss': 'guthon-gss', '.js': 'javascript', '.sql': 'sql'}.get(suffix, 'plaintext')
    total = max(len(before), len(after))
    end = offset + max_chars
    return {'path': path, 'name': item['name'], 'sourceType': item['metadata'].get('sourceType'), **versions,
            'before': before[offset:end], 'after': after[offset:end], 'offset': offset,
            'nextOffset': end if end < total else None, 'totalBeforeChars': len(before),
            'totalAfterChars': len(after), 'truncated': end < total,
            'view': 'readable' if readable else 'raw', 'language': language, 'message': message,
            'totalChanges': total_changes, 'formattingIgnored': readable, 'readonly': True}
