"""CQU login CLI and stable re-export surface for the shared login helpers.

This module stays the standalone ``python cqu_login.py`` entrypoint and keeps
exporting the historical names (SSO, METHOD, extract_ticket, ...). The
definitions live in cqu_login_shared so that cqu_login_cdp can depend on the
same leaf without importing this CLI module back.
"""
from cqu_login_shared import (
    DEFAULT_SERVICE, DYNAMIC_COOKIE_PAIR, METHOD, SSO, WANTED_COOKIES,
    _dynamic_cookie_pair_present, aes_encrypt_password, classify_send_code,
    extract_cookies, extract_ticket,
)

__all__ = [
    "DEFAULT_SERVICE", "DYNAMIC_COOKIE_PAIR", "METHOD", "SSO", "WANTED_COOKIES",
    "_dynamic_cookie_pair_present", "aes_encrypt_password", "classify_send_code",
    "extract_cookies", "extract_ticket", "run_login",
]


async def run_login(*args, **kwargs):
    # Delayed forwarding keeps cqu_login_cdp the sole owner of the CDP login
    # flow. cqu_login_cdp depends on cqu_login_shared, not on this module, so
    # this edge points one way only and does not form an import cycle.
    from cqu_login_cdp import run_login as login
    return await login(*args, **kwargs)


if __name__ == "__main__":
    import argparse
    import asyncio
    import getpass
    import json
    import os
    from pathlib import Path

    parser = argparse.ArgumentParser(description="CQU mail verification login using Chromium/CDP")
    parser.add_argument("--username")
    parser.add_argument("--method", choices=["mail"], default="mail")
    parser.add_argument("--service", default=DEFAULT_SERVICE)
    parser.add_argument("--out", default="cqu_session.json")
    parser.add_argument("--code-file")
    args = parser.parse_args()

    async def read_code():
        if not args.code_file:
            return await asyncio.to_thread(input, "请输入收到的 6 位验证码: ")
        path = Path(args.code_file)
        for _ in range(570):
            if path.exists():
                code = path.read_text().strip()
                if code:
                    path.unlink()
                    return code
            await asyncio.sleep(1)
        return ""

    result = asyncio.run(run_login(
        args.username or input("学号: ").strip(), getpass.getpass("密码: "),
        args.service, method=args.method, code_provider=read_code,
    ))
    descriptor = os.open(args.out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "w") as output:
        os.fchmod(output.fileno(), 0o600)
        json.dump(result["state"], output, ensure_ascii=False)
    print("会话已保存至", args.out)
