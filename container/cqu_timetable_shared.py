"""Leaf module shared by the fixed AllCourseSchedule browser actions.

It owns the timetable response primitives and nothing else: no browser
automation, no request orchestration, and no dependency on sibling action
modules.
"""
import datetime
import json


SESSION_INFO_PATH = "/api/resourceapi/session/info-detail"
SESSION_LIST_PATH = "/api/resourceapi/session/list"

ERROR_STATUS = {
    "APP_READY_TIMEOUT": 503,
    "TARGET_NOT_FOUND": 404,
    "AMBIGUOUS_TARGET": 409,
    "CURRENT_SESSION_CHANGED": 409,
    "CAPTURE_MISSING": 503,
    "CAPTURE_API_REJECTED": 502,
    "CAPTURE_BODY_TIMEOUT": 504,
    "WAF_CHALLENGE": 503,
    "SCHEMA_INVALID": 502,
    "CAPTURE_TRANSIENT": 503,
    "BROWSER_BUSY": 503,
    "BROWSER_DEADLINE": 503,
    "TGT_EXPIRED": 409,
    "PAGE_PERMISSION_DENIED": 403,
}

CLEAR_SELECTED_TARGETS_JS = """async () => {
  const visible = element => !!element && element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const click = element => {
    element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    element.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
    element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true }));
    element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  };
  const removals = [...document.querySelectorAll(
    '.ant-select-selection__choice__remove,.ant-select-selection__choice-remove,.ant-select-selection-item-remove'
  )].filter(visible);
  for (const removal of removals) click(removal);
  return removals.length;
}"""


class ExternalCaptureRecipeError(ValueError):
    """The browser recipe is not the one fixed typed action."""


class ExternalCaptureTransientError(RuntimeError):
    """A bounded school-page capture failed without exposing raw diagnostics."""

    def __init__(self, code="CAPTURE_TRANSIENT"):
        super().__init__(code)
        self.code = code if code in ERROR_STATUS else "CAPTURE_TRANSIENT"


def _json_entry(entry: dict, code: str) -> object:
    status = entry.get("status", 0)
    if status == 403:
        raise ExternalCaptureTransientError("PAGE_PERMISSION_DENIED")
    if status == 412:
        raise ExternalCaptureTransientError("WAF_CHALLENGE")
    if status == 401:
        raise ExternalCaptureTransientError("TGT_EXPIRED")
    if status != 200:
        raise ExternalCaptureTransientError(code)
    try:
        return json.loads(entry["body"])
    except Exception:
        raise ExternalCaptureTransientError("CAPTURE_BODY_TIMEOUT") from None


def _current_session(entries: list[dict]) -> dict:
    info = _json_entry(entries[0], "CAPTURE_API_REJECTED")
    full = _json_entry(entries[1], "CAPTURE_API_REJECTED")
    if not isinstance(info, dict) or not isinstance(full, dict):
        raise ExternalCaptureTransientError("SCHEMA_INVALID")
    session_id = info.get("curSessionId")
    sessions = full.get("sessionVOList")
    if not isinstance(session_id, str) or not isinstance(sessions, list):
        raise ExternalCaptureTransientError("SCHEMA_INVALID")
    matching = [item for item in sessions if isinstance(item, dict) and item.get("id") == session_id]
    if len(matching) != 1:
        raise ExternalCaptureTransientError("SCHEMA_INVALID")
    name = f"{matching[0].get('year', '')}{matching[0].get('term', '')}"
    begin_date = matching[0].get("beginDate")
    if not name or not isinstance(begin_date, str):
        raise ExternalCaptureTransientError("SCHEMA_INVALID")
    try:
        parsed_date = datetime.date.fromisoformat(begin_date)
    except ValueError:
        raise ExternalCaptureTransientError("SCHEMA_INVALID") from None
    if parsed_date.isoformat() != begin_date:
        raise ExternalCaptureTransientError("SCHEMA_INVALID")
    return {"id": session_id, "name": name, "beginDate": begin_date}


def _required_text(value: object, limit: int) -> str:
    if not isinstance(value, str) or not value or len(value) > limit or any(ord(ch) < 0x20 or ord(ch) == 0x7f for ch in value):
        raise ExternalCaptureTransientError("SCHEMA_INVALID")
    return value


def _optional_text(value: object):
    if value is None or value == "":
        return None
    return _required_text(value, 500)


async def _clear_selected_targets(page) -> None:
    try:
        outcome = await page.evaluate(CLEAR_SELECTED_TARGETS_JS, {})
        if not isinstance(outcome, int) or outcome < 0:
            raise ExternalCaptureTransientError("CAPTURE_TRANSIENT")
    except ExternalCaptureTransientError:
        raise
    except Exception:
        raise ExternalCaptureTransientError("CAPTURE_TRANSIENT") from None
