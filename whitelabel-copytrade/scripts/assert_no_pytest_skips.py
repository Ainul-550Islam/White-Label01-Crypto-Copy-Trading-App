#!/usr/bin/env python3
"""Fail a pytest run that skipped, xfailed or failed a test, or that collected fewer tests than the release claims.

Responsibility: the Python half of the two skip gates (scripts/assert-no-skipped-tests.mjs is the jest half).

WHY
---
A skipped test is a test nobody ran, an xfail is a test nobody expects to pass, and a collapsed collection looks exactly
like a fast green run: pytest exits 0 for all three. This reads the JUnit report pytest wrote and refuses each of them.

USAGE
-----
Run pytest and judge it in one step (the shape the release runs)::

    cd libs/trading-core && python ../../scripts/assert_no_pytest_skips.py --pytest-args tests --expect-min-passed 2300

or judge a report that something else produced::

    python scripts/assert_no_pytest_skips.py --junit report.xml

Without --junit or --pytest-args there is no report, so the gate exits 2 and proves nothing.

ALLOWLIST
---------
--allow-skip-reasons FILE names the skips that are expected because the test is an opt-in proof (a live testnet round
trip needs a key pair). An entry allows a skip only when BOTH its ``classnamePrefix`` matches the test's JUnit classname
and its ``reasonStartsWith`` matches the skip reason, so the same words on a test elsewhere are still refused. Allowed
skips are counted in the success line; they never count as passed, so --expect-min-passed still has to be met without
them. xfail and failures have no allowlist.

Exit codes: 0 clean, 1 a violation, 2 a usage error, an unreadable report, or a pytest configuration or collection failure.
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from pathlib import Path

NAME = "assert_no_pytest_skips"
EXIT_CLEAN, EXIT_VIOLATION, EXIT_USAGE = 0, 1, 2
# pytest's own exit codes: 0 all passed, 1 some failed, 5 nothing collected. 2, 3 and 4 (interrupted, internal error,
# usage error) mean the run itself did not work, so no count taken from it can be trusted.
PYTEST_COLLECTED_NOTHING = 5
PYTEST_RAN_TO_COMPLETION = {0, 1}
LISTED_AT_MOST = 12


class GateError(Exception):
    """A problem with how the gate was called or with the report it was given: exit 2, never a pass."""


@dataclass(frozen=True)
class Case:
    classname: str
    name: str
    outcome: str  # passed | failed | skipped | xfailed
    reason: str = ""

    @property
    def title(self) -> str:
        return f"{self.classname}::{self.name}" if self.classname else self.name


def read_junit(path: Path) -> list[Case]:
    try:
        root = ET.parse(path).getroot()
    except (OSError, ET.ParseError) as error:
        raise GateError(f"could not read {path}: {error}") from error
    cases: list[Case] = []
    for element in root.iter("testcase"):
        classname = element.get("classname", "")
        name = element.get("name", "")
        failure = element.find("failure")
        if failure is None:
            failure = element.find("error")
        skipped = element.find("skipped")
        if failure is not None:
            cases.append(Case(classname, name, "failed", failure.get("message", "")))
        elif skipped is not None:
            outcome = "xfailed" if "xfail" in (skipped.get("type") or "") else "skipped"
            cases.append(Case(classname, name, outcome, skipped.get("message", "")))
        else:
            cases.append(Case(classname, name, "passed"))
    return cases


def read_allowlist(path: Path) -> list[tuple[str, str]]:
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise GateError(f"could not read {path}: {error}") from error
    entries = payload.get("allowed") if isinstance(payload, dict) else None
    if not isinstance(entries, list):
        raise GateError(f'{path} must be an object with an "allowed" list')
    rules: list[tuple[str, str]] = []
    for index, entry in enumerate(entries):
        prefix = entry.get("classnamePrefix") if isinstance(entry, dict) else None
        reason = entry.get("reasonStartsWith") if isinstance(entry, dict) else None
        if not (isinstance(prefix, str) and prefix and isinstance(reason, str) and reason):
            raise GateError(f'{path}: entry {index} needs a non-empty "classnamePrefix" and "reasonStartsWith"')
        rules.append((prefix, reason))
    return rules


def is_allowed(case: Case, rules: list[tuple[str, str]]) -> bool:
    return any(case.classname.startswith(prefix) and case.reason.startswith(reason) for prefix, reason in rules)


def one_line(reason: str, limit: int = 140) -> str:
    """A failure message is a whole assertion dump; the first line is what a reviewer needs to find the test."""
    first = reason.strip().split("\n", 1)[0]
    return first if len(first) <= limit else first[: limit - 3] + "..."


def listed(cases: list[Case], with_reason: bool) -> list[str]:
    lines = [f"      {case.title}" + (f" - {one_line(case.reason)}" if with_reason and case.reason else "") for case in cases[:LISTED_AT_MOST]]
    if len(cases) > LISTED_AT_MOST:
        lines.append(f"      ... and {len(cases) - LISTED_AT_MOST} more")
    return lines


def judge(cases: list[Case], rules: list[tuple[str, str]], expect_min_passed: int) -> tuple[list[str], str]:
    """The reasons the run is not clean (empty when it is) and the one-line summary of what was measured."""
    failed = [case for case in cases if case.outcome == "failed"]
    xfailed = [case for case in cases if case.outcome == "xfailed"]
    skipped = [case for case in cases if case.outcome == "skipped"]
    refused = [case for case in skipped if not is_allowed(case, rules)]
    allowed = [case for case in skipped if is_allowed(case, rules)]
    passed = len(cases) - len(failed) - len(xfailed) - len(skipped)

    problems: list[str] = []
    if not cases:
        problems.append("the run collected zero tests, so nothing was checked (a collection failure looks like this)")
    if failed:
        problems.append("\n".join([f"{len(failed)} test(s) failed", *listed(failed, True)]))
    if xfailed:
        problems.append(
            "\n".join([f"{len(xfailed)} test(s) were expected to fail (xfail); an xfail is a test nobody expects to pass", *listed(xfailed, True)])
        )
    if refused:
        problems.append("\n".join([f"{len(refused)} test(s) were skipped", *listed(refused, True)]))
    if expect_min_passed and passed < expect_min_passed:
        problems.append(f"{passed} test(s) passed but this release claims at least {expect_min_passed}")

    allowlist = f"allowlist allowed {len(allowed)}" if rules else "no allowlist"
    summary = f"{passed} passed of {len(cases)} collected, {len(allowed)} skipped, {len(xfailed)} xfailed; {allowlist}"
    return problems, summary


def run_pytest(pytest_args: list[str], junit_out: Path) -> int:
    command = [sys.executable, "-m", "pytest", *pytest_args, f"--junitxml={junit_out}", "-p", "no:cacheprovider", "-q"]
    return subprocess.run(command, check=False).returncode


def parse(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog=NAME, description="Fail a pytest run that skipped, xfailed or failed a test.")
    source = parser.add_argument_group("the report to judge (exactly one)")
    source.add_argument("--junit", type=Path, help="a JUnit XML report that pytest already wrote")
    source.add_argument("--pytest-args", nargs="+", metavar="ARG", help="run pytest with these arguments and judge its report")
    parser.add_argument("--junit-out", type=Path, help="where --pytest-args writes its JUnit report (default: a temporary file)")
    parser.add_argument("--expect-min-passed", type=int, default=0, metavar="N", help="fail a run in which fewer than N tests passed")
    parser.add_argument("--allow-skip-reasons", type=Path, metavar="FILE", help="JSON allowlist of expected skips (see the module docstring)")
    args = parser.parse_args(argv)
    if args.junit is None and args.pytest_args is None:
        parser.error("a report is required: pass --junit FILE or --pytest-args ARG...")
    if args.junit is not None and args.pytest_args is not None:
        parser.error("pass either --junit or --pytest-args, not both")
    if args.expect_min_passed < 0:
        parser.error("--expect-min-passed must not be negative")
    return args


def main(argv: list[str]) -> int:
    args = parse(argv)
    try:
        rules = read_allowlist(args.allow_skip_reasons) if args.allow_skip_reasons else []
        if args.junit is not None:
            cases = read_junit(args.junit)
        else:
            temporary = None
            junit_out = args.junit_out
            if junit_out is None:
                handle, name = tempfile.mkstemp(prefix="wlct-pytest-", suffix=".xml")
                os.close(handle)
                temporary = junit_out = Path(name)
            try:
                code = run_pytest(args.pytest_args, junit_out)
                if code not in PYTEST_RAN_TO_COMPLETION | {PYTEST_COLLECTED_NOTHING}:
                    raise GateError(
                        f"pytest exited with code {code}: configuration or collection failure, so no skip count from this run can be trusted"
                    )
                cases = read_junit(junit_out) if junit_out.exists() else []
            finally:
                if temporary is not None:
                    temporary.unlink(missing_ok=True)
    except GateError as error:
        print(f"{NAME}: {error}", file=sys.stderr)
        return EXIT_USAGE

    problems, summary = judge(cases, rules, args.expect_min_passed)
    if problems:
        print(f"{NAME}: FAILED", file=sys.stderr)
        for problem in problems:
            first, *rest = problem.split("\n")
            print(f"  - {first}", file=sys.stderr)
            for line in rest:
                print(line, file=sys.stderr)
        return EXIT_VIOLATION
    print(f"{NAME}: clean ({summary})")
    return EXIT_CLEAN


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
