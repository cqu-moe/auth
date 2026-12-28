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
    "CAPTURE_BODY_TOO_LARGE": 502,
    "WAF_CHALLENGE": 503,
    "SCHEMA_INVALID": 502,
    "CAPTURE_TRANSIENT": 503,
    "BROWSER_BUSY": 503,
    "BROWSER_DEADLINE": 503,
    "TGT_EXPIRED": 409,
    "PAGE_PERMISSION_DENIED": 403,
}

TIMETABLE_GET_JS = """async ({ path, base, timeout, courseCatalog }) => {
  if (location.origin === 'null' || new URL(base + path).origin !== location.origin) {
    return { status: 0, body: '' };
  }
  const cancelFunctions = [];
  let timer;
  try {
    for (const element of document.querySelectorAll('*')) {
      const seen = new Set();
      let vm = element.__vue__;
      while (vm && typeof vm === 'object' && !seen.has(vm)) {
        seen.add(vm);
        if (typeof vm.sessionId === 'string' && vm.sessionId
            && typeof vm.getSearchList === 'function'
            && typeof vm.postJsonRequest === 'function'
            && typeof vm.getRequest === 'function') {
          const timeoutRequest = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('directory get timeout')), timeout);
          });
          let response;
          try {
            const request = vm.getRequest(path, base, cancelFunctions);
            response = await Promise.race([request, timeoutRequest]);
          } catch (error) {
            const status = error?.response?.status;
            if (typeof status === 'number' && status > 0) {
              return { status, body: '' };
            }
            throw new Error("timetable request failed");
          }
          if (!response || typeof response !== 'object') return { status: 0, body: '' };
          const status = response.status;
          if (status !== 200) return { status, body: '' };
          const data = response.data;
          if (!courseCatalog) return { status, body: JSON.stringify(data ?? null) };

          // Project before CDP serializes the result. Keep invalid rows invalid
          // and preserve both codes for the existing Python validator.
          const rows = Array.isArray(data?.data) ? data.data.map(row =>
            row && typeof row === 'object' && !Array.isArray(row)
              ? { id: row.id, name: row.name, codeR: row.codeR, code: row.code } : null
          ) : null;
          return { status, body: JSON.stringify({
            ok: data?.ok, status: data?.status, code: data?.code, data: rows
          }) };
        }
        vm = vm.$parent;
      }
    }
    return { status: 0, componentMissing: true, body: '' };
  } finally {
    if (timer) clearTimeout(timer);
    for (const cancel of cancelFunctions) {
      try { if (typeof cancel === 'function') cancel(); } catch (error) {}
    }
  }
}"""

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


def _timetable_content(row: dict) -> dict:
    """Keep only display fields. The caller verifies and retains ownership separately."""
    typed = {}
    try:
        day = row.get("weekDay")
        if day is not None:
            if (not isinstance(day, (str, int)) or isinstance(day, bool)
                    or not str(day).isdigit() or not 1 <= int(day) <= 7):
                return {}
            typed["weekDay"] = int(day)
        for key in ("courseName", "instructorName", "roomName", "position", "campusName",
                    "teachingWeek", "period", "exprProjectName"):
            text = _optional_text(row.get(key))
            if text is not None:
                typed[key] = text
        # An intentional absence of a time slot is independent of wholeWeekOccupy.
        if row.get("notArrangeTimeAndRoom") is True and day is None and "period" not in typed:
            typed["notArrangeTimeAndRoom"] = True
            for key in ("courseCode", "classNbr"):
                text = _optional_text(row.get(key))
                if text is not None:
                    typed[key] = text
    except ExternalCaptureTransientError:
        return {}
    return typed


async def _clear_selected_targets(page) -> None:
    try:
        outcome = await page.evaluate(CLEAR_SELECTED_TARGETS_JS, {})
        if not isinstance(outcome, int) or outcome < 0:
            raise ExternalCaptureTransientError("CAPTURE_TRANSIENT")
    except ExternalCaptureTransientError:
        raise
    except Exception:
        raise ExternalCaptureTransientError("CAPTURE_TRANSIENT") from None
