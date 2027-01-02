"""First save for a new API procedure, including functions with a nonempty template."""

import base64
import json
import re
from urllib.parse import quote

from common.source_format import GENERATED_HEADER_MARKER
from .client import ApiError
from .store import digest

INFO = "/develop/procedure/admin/getFunInfo.htm"
SAVE = "/develop/procedure/admin/saveFunScript.htm"
PROTOCOL = "native-first"


def unversioned(metadata):
    return (metadata.get("sourceType") == "procedure" and metadata.get("versionMac") in (None, "")
            and metadata.get("isInhert") in (None, "", 0, "0") and not metadata.get("remoteDeleted"))


def _identity(metadata):
    return {key: metadata[key] for key in ("procedureId", "funId")}


def _check_catalog(client, meta):
    """Some native editors omit the parent ID. Resolve it through their own catalog."""
    def unique(endpoint, form, key, expected):
        data = client.request("/develop/procedure/admin/" + endpoint, form=form)
        rows = data.get("list") if isinstance(data, dict) else None
        if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
            raise ApiError("API_RESPONSE_INVALID", "谷神过程目录不完整，无法核对函数归属")
        matches = [row for row in rows if row.get(key) == expected]
        if not expected or len(matches) != 1:
            raise ApiError("API_IDENTITY_MISMATCH", "谷神过程包或函数无法唯一定位")
        return matches[0]

    parent = unique("getProcTree.htm", {"dataSourceId": meta["dataSourceId"]},
                    "procedureAliasId", meta.get("procedureAliasId"))
    if parent.get("procedureId") != meta["procedureId"]:
        raise ApiError("API_IDENTITY_MISMATCH", "谷神过程包身份已改变")
    function = unique("getFunList.htm", {"procedureId": meta["procedureId"]}, "funId", meta["funId"])
    if function.get("procedureId", meta["procedureId"]) != meta["procedureId"]:
        raise ApiError("API_IDENTITY_MISMATCH", "谷神函数所属过程包已改变")


def inspect_baseline(client, current, incoming):
    """Require two matching reads of the same function, never infer absence from a failed read."""
    meta = current["metadata"]
    if (meta.get("sourceType") != "procedure" or incoming.kind != "procedure" or incoming.readonly
            or current["readonly"] or current["path"] != incoming.path or meta.get("remoteDeleted")
            or digest(incoming.content) != current["baseHash"]):
        raise ApiError("API_SOURCE_STALE", "过程函数身份或平台正文已变化，请先核对差异")
    response = client.request(INFO, form=_identity(meta))
    bean = response.get("bean") if isinstance(response, dict) else None
    if (not isinstance(bean, dict) or bean.get("funId") != meta["funId"]
            or bean.get("procedureId", meta["procedureId"]) != meta["procedureId"]):
        raise ApiError("API_SOURCE_STALE", "谷神函数详情与下载对象的身份不一致，请核对所属过程包和函数编码")
    # Before the first revision the download can supply a generated template
    # while the native editor omits funScript. A present value still has to match.
    if "funScript" not in bean:
        if (not unversioned(meta) or "procedureId" not in bean
                or any(bean.get(k) is None or meta.get(k) is None for k in ("isTran", "isReturn"))):
            raise ApiError("API_SOURCE_STALE", "谷神未返回函数正文，无法确认首次保存条件")
    elif bean["funScript"] != incoming.content:
        raise ApiError("API_SOURCE_STALE", "谷神函数详情与下载正文不一致，请核对平台修改历史")
    if "procedureId" not in bean:
        _check_catalog(client, meta)
    version = meta.get("versionMac")
    if version not in (None, "") and (not isinstance(version, str) or not version.strip()):
        raise ApiError("API_SOURCE_STALE", "过程函数版本无效，不能判为首次保存")
    for record in (meta, incoming.metadata, bean):
        actual = record.get("versionMac")
        if not (actual == version or actual in (None, "") and version in (None, "")):
            raise ApiError("API_SOURCE_STALE", "过程函数版本已变化，请重新同步并核对")
        if record.get("isInhert") not in (None, "", 0, "0") or record.get("prodScript"):
            raise ApiError("API_INHERITANCE_STALE", "继承函数请核对父级来源和平台记录")
        for key in ("dataSourceId", "procedureId", "funId", "subPath", "isTran", "isReturn"):
            if key in record and key in meta and str(record[key]) != str(meta[key]):
                raise ApiError("API_IDENTITY_MISMATCH", "函数身份、事务或返回类型已改变")
        owner = record.get("checkOutUserId")
        if owner and owner != (getattr(client, "session", None) or {}).get("userId"):
            raise ApiError("API_CHECKOUT_REQUIRED", "过程函数已由其他账号签出，请先核对签出人")
    return bean


def _native_script(current, incoming, bean):
    """A new native editor has no script. The download can still wrap it in a declaration."""
    text = current["content"]
    template = incoming.content
    if "funScript" in bean or GENERATED_HEADER_MARKER not in template:
        return text
    head, end, declaration = template.partition("*/")
    name = re.escape(current["metadata"]["funId"])
    if not (head.lstrip("\ufeff").startswith("/**") and end and GENERATED_HEADER_MARKER in head
            and re.fullmatch(r"\s*@DECLARE_PROCEDURE[ \t]+" + name + r"\([^()\r\n]*\)[ \t]*\r?\n", declaration)):
        return text
    if not text.startswith(template):
        raise ApiError("API_SOURCE_STALE", "首次保存的函数头或参数已变化，请保留谷神生成的声明并仅修改正文")
    return text[len(template):]


def first_save_form(client, current, incoming):
    if not unversioned(current["metadata"]):
        raise ApiError("API_SOURCE_STALE", "仅无版本的非继承过程函数可首次保存")
    bean = inspect_baseline(client, current, incoming)
    payload = json.dumps({"script": _native_script(current, incoming, bean)}, ensure_ascii=False, separators=(",", ":"))
    # The editor passes bean.versionMac to vue-resource's form serializer:
    # a missing property becomes JS undefined, while null becomes an empty value.
    version = "" if "versionMac" in bean else "undefined"
    return {**_identity(current["metadata"]),
            "funScript": quote(base64.b64encode(payload.encode()).decode(), safe=""),
            "isBase64": 1, "flag": 0, "versionMac": version}


def check_saved_version(incoming, result):
    if result.get("procedureProtocol") != PROTOCOL:
        return
    version = incoming.metadata.get("versionMac")
    accepted = result.get("acceptedVersion")
    if (incoming.kind != "procedure" or not isinstance(version, str) or not version.strip()
            or accepted is not None and version != accepted):
        raise ApiError("API_UPLOAD_READBACK_MISMATCH", "首次保存未回读到匹配的谷神版本，请保留原编号核对，切勿重发")
