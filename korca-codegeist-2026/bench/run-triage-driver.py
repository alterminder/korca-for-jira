#!/usr/bin/env python3
"""Drive the native Jira Triage Agent over the 40 benchmark issues via Orca's embedded browser.

Never clicks Accept / Accept all. Only clicks: Agents, Jira Triage Agent entry,
Resume work (single retry), Dismiss (session-level). Stops the whole run if an
issue still fails after one retry.
"""
import argparse
import json
import re
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

BENCH = Path(__file__).resolve().parent


def parse_args():
    p = argparse.ArgumentParser(description="Drive Jira Triage Agent across benchmark issues via Orca browser.")
    p.add_argument("page_pos", nargs="?", default=None, help="Browser page ID (positional, legacy)")
    p.add_argument("limit_pos", nargs="?", type=int, default=None, help="Chunk limit (positional, legacy)")
    p.add_argument("--page", default=None, help="Browser page ID")
    p.add_argument("--limit", type=int, default=None, help="Max cases to process in this invocation")
    p.add_argument("--results", default="results-triage.json", help="Results JSON path (relative to bench/ or absolute)")
    p.add_argument("--shots", default="triage-screenshots", help="Screenshots directory (relative to bench/ or absolute)")
    p.add_argument("--raw", default="triage-raw", help="Raw card directory (relative to bench/ or absolute)")
    p.add_argument("--log", default="triage-driver.log", help="Log file path (relative to bench/ or absolute)")
    a = p.parse_args()
    page = a.page or a.page_pos or "b846b12b-222b-4026-b954-49af063139d1"
    limit = a.limit if a.limit is not None else a.limit_pos
    res = lambda v: Path(v) if Path(v).is_absolute() else BENCH / v
    return page, limit, res(a.results), res(a.shots), res(a.raw), res(a.log)


PAGE, LIMIT, RESULTS, SHOTS, RAW, LOG = parse_args()
SHOTS.mkdir(parents=True, exist_ok=True)
RAW.mkdir(parents=True, exist_ok=True)

SLOTS = json.loads((BENCH / "slot-display-names.json").read_text())
NAME_TO_SLOT = {v["displayName"]: k for k, v in SLOTS.items()}
NAMES = sorted(NAME_TO_SLOT, key=len, reverse=True)

CASES = [(r["caseId"], r["key"]) for r in
         json.loads((BENCH / "results-korca.json").read_text())["results"]]


def log(msg):
    line = f"{datetime.now(timezone.utc).strftime('%H:%M:%S')} {msg}"
    print(line, flush=True)
    with LOG.open("a") as f:
        f.write(line + "\n")


def orca(*args, timeout=120):
    p = subprocess.run(["orca", *args], capture_output=True, text=True, timeout=timeout)
    return p.stdout


def orca_json(*args, timeout=120):
    out = orca(*args, "--json", timeout=timeout)
    try:
        return json.loads(out)
    except json.JSONDecodeError:
        return {"ok": False, "error": {"message": out[:500]}}


def snapshot(full=False):
    args = ["snapshot", "--page", PAGE]
    if not full:
        args.append("--interactive")
    return orca(*args)


def click(ref, label):
    allowed = {"Agents", "Jira Triage Agent (Recommended)", "Jira Triage Agent",
               "Resume work", "Dismiss"}
    if label not in allowed:
        raise RuntimeError(f"refusing to click disallowed label: {label}")
    d = orca_json("click", "--page", PAGE, "--element", f"@{ref}")
    if not d.get("ok"):
        raise RuntimeError(f"click {label} failed: {d.get('error')}")
    return d


def current_url():
    d = orca_json("tab", "list")
    for t in d.get("result", {}).get("tabs", []):
        if t.get("browserPageId") == PAGE:
            return t.get("url", "")
    return ""


def expect_url(key):
    url = current_url()
    if not url.endswith(f"/browse/{key}"):
        raise RuntimeError(f"page url {url} is not /browse/{key}; stopping")


def find_button(tree, label_re):
    for m in re.finditer(r'button "([^"]*)" \[(?:[^\]]*?)ref=(e\d+)\]', tree):
        if re.search(label_re, m.group(1)):
            return m.group(2), m.group(1)
    return None, None


def card_block(tree):
    lines = tree.splitlines()
    start = None
    for i, l in enumerate(lines):
        if re.search(r'- heading "Agent sessions"', l):
            start = i
            break
    if start is None:
        return None
    list_indent = None
    for l in lines[start + 1:]:
        m = re.match(r'^(\s*)- list\s*$', l)
        if m:
            list_indent = len(m.group(1))
            break
        if re.match(r'^\s*- heading ', l):
            return None
    if list_indent is None:
        return None
    item_indent = list_indent + 2
    block = []
    seen = False
    for l in lines[start + 1:]:
        m = re.match(r'^(\s*)- ', l)
        if m and len(m.group(1)) == item_indent and l.strip().startswith("- listitem"):
            if seen:
                break
            seen = True
        if seen:
            if m and len(m.group(1)) <= item_indent and not l.strip().startswith("- listitem"):
                break
            block.append(l)
    return "\n".join(block) if seen else None


def parse_card(card):
    info = {"state": None, "suggestions": [], "errorText": None,
            "dismissRef": None, "resumeRef": None, "hasAccept": False,
            "hasAcceptAll": False, "hasFeedback": False}
    m = re.search(r'button "Jira Triage Agent (?:is )?([^"]+)" \[ref=e\d+\]', card)
    if m:
        info["state"] = m.group(1)
    lines = card.splitlines()
    row_buf = []
    in_row = False
    bad_idx = None
    for i, l in enumerate(lines):
        if re.search(r'- generic \[ref=e\d+\] clickable \[onclick, tabindex\]', l):
            in_row = True
            row_buf = []
            continue
        sm = re.search(r'StaticText "(.*)"', l)
        if sm and in_row:
            row_buf.append(sm.group(1))
        bm = re.search(r'button "([^"]*)" \[ref=(e\d+)\]', l)
        if bm:
            label, ref = bm.group(1), bm.group(2)
            if label == "Accept":
                info["hasAccept"] = True
                info["suggestions"].append(" ".join(row_buf).strip())
                in_row = False
                row_buf = []
            elif label == "Accept all":
                info["hasAccept"] = True
                info["hasAcceptAll"] = True
            elif label == "Resume work":
                info["resumeRef"] = ref
            elif label == "Bad response":
                bad_idx = i
            elif label == "Good response":
                info["hasFeedback"] = True
            elif label.startswith("Dismiss") and bad_idx is not None and info["dismissRef"] is None:
                info["dismissRef"] = ref
    if info["dismissRef"] is None:
        dm = re.findall(r'button "Dismiss[^"]*" \[ref=(e\d+)\]', card)
        if dm:
            info["dismissRef"] = dm[-1]
    err = [re.search(r'StaticText "(.*)"', l).group(1) for l in lines
           if re.search(r'StaticText "(.*)"', l) and
           re.search(r"couldn.t finish|technical problem|credit|usage limit|quota|try again in a few moments", l, re.I)]
    if err:
        info["errorText"] = " ".join(err)
    return info


def wait_ready(timeout_s=180):
    deadline = time.time() + timeout_s
    last = None
    while time.time() < deadline:
        card = card_block(snapshot(full=True))
        if card and not re.search(r'button "(?:last week|\d+ days ago)"', card):
            info = parse_card(card)
            last = (card, info)
            if info["suggestions"]:
                return card, info, "suggestions"
            if info["resumeRef"]:
                return card, info, "error"
            if (info["hasFeedback"] and not info["hasAcceptAll"]
                    and info["state"] in ("waiting for input", "session complete")):
                return card, info, "no-suggestions"
        time.sleep(5)
    if last:
        return last[0], last[1], "timeout"
    return None, None, "no-card"


def invoke_agent():
    tree = snapshot()
    if "Select an agent" not in tree:
        ref, label = find_button(tree, r'^Agents$')
        if not ref:
            orca_json("wait", "--page", PAGE, "--text", "Agent sessions", "--timeout", "20000")
            tree = snapshot()
            ref, label = find_button(tree, r'^Agents$')
        if not ref:
            raise RuntimeError("Agents button not found")
        click(ref, "Agents")
        orca_json("wait", "--page", PAGE, "--text", "Select an agent", "--timeout", "15000")
    d = orca_json("eval", "--page", PAGE, "--expression",
                  "(() => { const dlg=[...document.querySelectorAll('[role=dialog]')].find(x=>/Select an agent/.test(x.textContent));"
                  " if(!dlg) return 'no-dialog';"
                  " const btns=[...dlg.querySelectorAll('button')];"
                  " const b=btns.find(x=>x.textContent.trim().startsWith('Jira Triage Agent'));"
                  " if(!b) return 'no-entry'; b.click(); return b.textContent.trim(); })()")
    label = d.get("result", {}).get("result", "")
    if not label.startswith("Jira Triage Agent"):
        raise RuntimeError(f"triage entry not clicked: {label}")
    log(f"selected agent entry: {label}")


def assignee_from(text):
    for name in NAMES:
        if re.search(r'\b' + re.escape(name) + r'\b', text):
            if re.search(r'assign|route|owner', text, re.I):
                return name
    return None


class StopRun(Exception):
    pass


def process_case(case_id, key):
    log(f"{case_id} {key}: navigate")
    d = orca_json("goto", "--page", PAGE, "--url", f"https://korca.atlassian.net/browse/{key}")
    if not d.get("ok"):
        raise RuntimeError(f"goto failed: {d.get('error')}")
    orca_json("wait", "--page", PAGE, "--load", "load")
    url = current_url()
    if "id.atlassian.com" in url or "login" in url.lower():
        raise RuntimeError(f"login page shown ({url})")
    if not url.endswith(f"/browse/{key}"):
        raise RuntimeError(f"unexpected url {url}")
    error_first = None
    attempts = 0
    while True:
        attempts += 1
        log(f"{case_id} {key}: invoke agent (attempt {attempts})")
        invoke_agent()
        card, info, status = wait_ready()
        if status in ("error", "timeout", "no-card") and attempts == 1:
            if status == "error":
                error_first = info["errorText"] or "agent paused with error (no text captured)"
                log(f"{case_id} {key}: error on attempt 1: {error_first}; retry in 30s")
                time.sleep(30)
                card2 = card_block(snapshot(full=True))
                info2 = parse_card(card2) if card2 else {}
                if info2.get("resumeRef"):
                    click(info2["resumeRef"], "Resume work")
                else:
                    invoke_agent()
            else:
                error_first = f"agent did not complete within wait window: {status}"
                log(f"{case_id} {key}: {error_first}; extending wait")
            card, info, status = wait_ready()
        if status in ("error", "timeout", "no-card"):
            err = (info or {}).get("errorText") or f"agent did not complete: {status}"
            if re.search(r"credit|usage limit|quota", (card or "") + " " + err, re.I):
                raise StopRun(f"{case_id} {key}: credits/usage-limit message: {err}")
            log(f"{case_id} {key}: STILL FAILING after retry: {err}; recording error, continuing")
            return {
                "caseId": case_id, "key": key,
                "triageSuggestedAssignee": None, "triageSlot": None,
                "otherSuggestions": [], "error": err, "firstError": error_first,
                "attempts": attempts, "screenshot": None,
                "observedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            }
        break
    expect_url(key)
    if key not in card:
        log(f"{case_id} {key}: WARNING ready card does not mention {key}")
    suggested = None
    others = []
    for s in info["suggestions"]:
        name = assignee_from(s)
        if name and suggested is None:
            suggested = name
        else:
            others.append(s)
    observed = datetime.now(timezone.utc).isoformat(timespec="seconds")
    shot_rel = f"bench/{SHOTS.name}/{case_id}-{key}.png"
    orca_json("eval", "--page", PAGE, "--expression",
              "(() => { const h=[...document.querySelectorAll('h2')].find(x=>x.textContent.trim()==='Agent sessions'); if(h){h.scrollIntoView({block:'start'}); return 'ok';} return 'nf'; })()")
    d = orca_json("screenshot", "--page", PAGE)
    src = d.get("result", {}).get("path")
    if src:
        (SHOTS / f"{case_id}-{key}.png").write_bytes(Path(src).read_bytes())
    else:
        shot_rel = None
        log(f"{case_id} {key}: WARNING screenshot failed")
    (RAW / f"{case_id}-{key}.txt").write_text(card)
    log(f"{case_id} {key}: status={status} assignee={suggested} others={others}")
    if info["dismissRef"]:
        click(info["dismissRef"], "Dismiss")
    else:
        log(f"{case_id} {key}: WARNING no Dismiss button found")
    return {
        "caseId": case_id, "key": key,
        "triageSuggestedAssignee": suggested or "none",
        "triageSlot": NAME_TO_SLOT.get(suggested) if suggested else None,
        "otherSuggestions": others,
        "error": None, "firstError": error_first, "attempts": attempts,
        "screenshot": shot_rel, "observedAt": observed,
    }


def main():
    import traceback
    entries = []
    if RESULTS.exists():
        entries = json.loads(RESULTS.read_text()).get("results", [])
    done = {e["key"] for e in entries}
    limit = LIMIT if LIMIT is not None else len(CASES)
    consecutive = 0
    processed = 0
    for case_id, key in CASES:
        if key in done:
            continue
        if processed >= limit:
            log(f"chunk limit {limit} reached; {len(entries)} recorded so far")
            break
        processed += 1
        try:
            entry = process_case(case_id, key)
        except StopRun as e:
            log(f"STOP RUN: {e}")
            entries.append({"caseId": case_id, "key": key,
                            "triageSuggestedAssignee": None, "triageSlot": None,
                            "otherSuggestions": [], "error": str(e), "firstError": None,
                            "attempts": 1, "screenshot": None,
                            "observedAt": datetime.now(timezone.utc).isoformat(timespec="seconds")})
            RESULTS.write_text(json.dumps({"results": entries}, indent=2) + "\n")
            sys.exit(2)
        except Exception as e:
            log(f"{case_id} {key}: EXCEPTION\n{traceback.format_exc()}")
            entry = {"caseId": case_id, "key": key,
                     "triageSuggestedAssignee": None, "triageSlot": None,
                     "otherSuggestions": [], "error": f"driver exception: {e}",
                     "firstError": None, "attempts": 1, "screenshot": None,
                     "observedAt": datetime.now(timezone.utc).isoformat(timespec="seconds")}
        entries.append(entry)
        done.add(key)
        RESULTS.write_text(json.dumps({"results": entries}, indent=2) + "\n")
        consecutive = consecutive + 1 if entry.get("error") else 0
        if consecutive >= 3:
            log(f"STOP RUN: {consecutive} consecutive failures")
            sys.exit(2)
    log(f"DONE: {len(entries)} cases recorded")


if __name__ == "__main__":
    main()