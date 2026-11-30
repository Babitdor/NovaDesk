#!/usr/bin/env bash
# End-to-end run of the real UI against the fake backend in e2e/fake-backend.js.
# Needs `agent-browser` on PATH and the dev server up: `npx vite --port 1420`.
# Usage: bash e2e/run.sh   (exit code 1 if any check fails)
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'   # Git Bash would rewrite a leading "/" in /compress
URL=${URL:-http://localhost:1420/e2e/index.html}
fail=0

ab() { timeout 40 agent-browser "$@" 2>&1; }
js() { ab eval "$1" | sed -e 's/^"//' -e 's/"$//' -e 's/\\"/"/g' -e 's/\n/\n/g'; }
fresh() { ab open "$URL?fresh" >/dev/null; ab wait 1500 >/dev/null; }
plan() { ab eval "window.__fake.plan = $1; 1" >/dev/null; }
send() { ab fill 'textarea[aria-label="Prompt"]' "$1" >/dev/null; ab click 'button.send' >/dev/null; }
check() { # check "name" "actual" "expected substring"
  if [[ "$2" == *"$3"* ]]; then echo "PASS  $1"; else echo "FAIL  $1"; echo "      expected to contain: $3"; echo "      got: $2"; fail=1; fi
}
lastReply() { js "[...document.querySelectorAll('.msg-assistant')].at(-1)?.textContent ?? '(none)'"; }
settings() { js "JSON.stringify(JSON.parse(localStorage.getItem('nova.desktop.settings.v1')).compression)"; }

fresh; plan "{ reply: 'All done.', deltaMs: 5 }"
send "explain the build"; ab wait 800 >/dev/null
check "a plain turn streams its reply" "$(lastReply)" "All done."
check "compression off sends the prompt untouched" "$(js 'window.__fake.turns.at(-1).prompt')" "explain the build"
check "the turn ends and the composer is idle" "$(js "!document.querySelector('.composer button.stop')")" "true"

send "/compress caveman ultra"; ab wait 600 >/dev/null
check "/compress persists mode and level" "$(settings)" '{"mode":"caveman","level":"ultra"}'
send "why does a < b fail"; ab wait 800 >/dev/null
sent=$(js 'window.__fake.turns.at(-1).prompt')
check "the directive travels with the prompt" "$sent" "[Reply style: caveman, ultra]"
check "the prompt itself is intact after the directive" "$(js "window.__fake.turns.at(-1).prompt.split(String.fromCharCode(10)).at(-1)")" "why does a < b fail"
check "the full official skill is sent on the first styled turn" "$sent" "Respond terse like smart caveman"
send "and the next one"; ab wait 800 >/dev/null
second=$(js 'window.__fake.turns.at(-1).prompt')
check "a later turn of the session carries only a reminder" "$second" "Reply style still on: caveman, ultra"
check "the reminder does not repeat the skill" "$(js "window.__fake.turns.at(-1).prompt.includes('Respond terse like')")" "false"
check "the transcript shows what was typed, not the directive" "$(js "[...document.querySelectorAll('.msg-user')].at(-2).textContent")" "why does a < b fail"
send "/log"; ab wait 700 >/dev/null
check "slash commands are never prefixed" "$(js 'window.__fake.turns.at(-1).prompt')" "/log"
send "/compress caveman extreme"; ab wait 500 >/dev/null
check "a bad /compress is refused and changes nothing" "$(settings)" '{"mode":"caveman","level":"ultra"}'
send "/compress caveman lite"; ab wait 500 >/dev/null
check "a level the mode does not publish is refused" "$(settings)" '{"mode":"caveman","level":"ultra"}'

ab click 'button.compression-trigger' >/dev/null; ab wait 300 >/dev/null
ab click '.compression-menu button[data-mode="ponytail:lite"]' >/dev/null; ab wait 300 >/dev/null
check "the picker sets mode and level together" "$(settings)" '{"mode":"ponytail","level":"lite"}'
ab click 'button.compression-trigger' >/dev/null; ab wait 300 >/dev/null
ab click '.compression-menu button[data-mode="off"]' >/dev/null; ab wait 300 >/dev/null
check "off remembers the last level" "$(settings)" '{"mode":"off","level":"lite"}'
send "back to normal"; ab wait 800 >/dev/null
check "turning it off tells the session once" "$(js 'window.__fake.turns.at(-1).prompt')" "Reply style off"
send "and again"; ab wait 800 >/dev/null
check "then the prompt goes out untouched" "$(js 'window.__fake.turns.at(-1).prompt')" "and again"

fresh
plan "{ reply: Array.from({length:80},(_, i)=>'w'+i).join(' '), deltaMs: 8 }"
send "stream a lot"; ab wait 1500 >/dev/null
check "a long stream arrives whole" "$(lastReply)" "w79"
check "listeners are registered once, not per streamed delta" "$(js "window.__fake.listeners.listen['nova:focus-chat'] + ' registrations'")" "2 registrations" # 2 = StrictMode's double mount

fresh
ab eval "window.requestAnimationFrame = () => 0" >/dev/null   # a hidden window: frames never fire
plan "{ reply: 'live text while hidden', deltaMs: 10, hold: true }"
send "hello"; ab wait 700 >/dev/null
check "text shows mid-turn even when animation frames are paused" "$(lastReply)" "live text while hidden"
ab click '.composer button.stop' >/dev/null; ab wait 500 >/dev/null

fresh
plan "{ reply: 'ran it', deltaMs: 5, approval: true }"
send "run the tests"; ab wait 600 >/dev/null
check "an approval request raises its card" "$(js "document.querySelector('.approval')?.textContent ?? '(no card)'")" "needs permission"
ab click '.approval button.approve' >/dev/null; ab wait 800 >/dev/null
check "approving answers the backend with approve" "$(js "JSON.stringify(window.__fake.calls.filter(c=>c.cmd==='respond_approval').map(c=>c.args.reply))")" '"approve":true'
check "the turn resumes and finishes after approval" "$(lastReply)" "ran it"

fresh
plan "{ reply: 'one two three', deltaMs: 10, hold: true }"
send "long job"; ab wait 600 >/dev/null
ab click '.composer button.stop' >/dev/null; ab wait 700 >/dev/null
check "Stop sends exactly one cancel and the composer frees up" "$(js "window.__fake.calls.filter(c=>c.cmd==='cancel_turn').length + ' ' + !document.querySelector('.composer button.stop')")" "1 true"

ab eval "window.__copied=null; navigator.clipboard.writeText = (t) => { window.__copied = t; return Promise.resolve() }; 1" >/dev/null
plan "{ reply: 'Fixed it.', deltaMs: 5 }"
send "/transcript"; ab wait 500 >/dev/null
check "/transcript copies the task as Markdown" "$(js 'window.__copied')" "## You"

# --- Council: the reporter may not start until reviewers approve ------------------------
# Each prompt is classified by text only the app writes, so the order of kinds below is the
# order the app actually ran its stages in.
RESPOND='window.__fake.kinds = []; window.__fake.calls2 = 0; window.__fake.finalPrompt = "";
window.__fake.respond = (p) => {
  const kind = p.includes("You choose the reviewers") ? "convene" : p.includes("You are a council reviewer") ? "review"
    : p.includes("did not approve it") ? "revise" : p.includes("report work and verification") ? "final"
    : p.includes("Send your teammates a short plan") ? "plan" : "worker";
  window.__fake.kinds.push(kind);
  if (kind === "final") window.__fake.finalPrompt = p;
  if (kind === "convene") return "[\"layout\", \"security\"]";
  if (kind === "review") {
    const n = ++window.__fake.calls2, round = Math.ceil(n / 2);
    if (window.__fake.silent) return "Looks fine to me.";
    const score = round === 1 && p.includes("security") ? 6 : 9;
    return "Notes for the lens.\n[[COUNCIL_SCORE: " + score + "]]";
  }
  return kind + " done";
}; 1'
council_settings() { js "JSON.stringify(JSON.parse(localStorage.getItem('nova.desktop.settings.v1')).team.council)"; }
# The panel's switch is the only step: turning Council on starts the team by itself.
team_with_council() {
  ab click '.council-trigger' >/dev/null; ab wait 300 >/dev/null
  ab click '.council-menu button[role="switch"]' >/dev/null; ab wait 300 >/dev/null
  ab press Escape >/dev/null; ab wait 200 >/dev/null
  ab eval "$RESPOND" >/dev/null
}
kinds() { js "window.__fake.kinds.join(',')"; }

fresh
ab click '.council-trigger' >/dev/null; ab wait 300 >/dev/null
check "the panel opens with Council off and the defaults selected" "$(js "[...document.querySelectorAll('.council-menu [aria-checked=true]')].map(e=>e.textContent||e.getAttribute('aria-label')).join('|')")" "9.0|10|Auto"
pick() { ab eval "[...document.querySelectorAll('.council-menu [role=radiogroup][aria-label=\"$1\"] [role=radio]')].find(b => b.textContent === '$2').click()" >/dev/null; }
pick "Target score" "9.5"; pick "Max rounds" "5"; pick "Reviewers" "3"
ab click '.council-menu .council-start input' >/dev/null; ab wait 300 >/dev/null
check "choosing target, rounds and the new-thread default saves them as the defaults" "$(council_settings)" '"targetScore":9.5'
check "rounds and reviewer count are saved too" "$(council_settings)" '"maxRounds":5,"reviewers":3'
check "and so is the new-thread default" "$(council_settings)" '"startNew":true'
ab click '.council-menu button[role="switch"]' >/dev/null; ab wait 300 >/dev/null
check "turning Council on starts a team for the task" "$(js "document.querySelector('.composer')?.textContent ?? ''")" "Team"
check "the scales button shows it is on" "$(js "document.querySelector('.council-trigger').getAttribute('data-on')")" "true"
ab press Escape >/dev/null
ab click '.rail button:has-text("NEW TASK"), button:has-text("New task")' >/dev/null 2>&1; ab wait 400 >/dev/null
check "with the default on, a new thread starts with Council on" "$(js "document.querySelector('.council-trigger').getAttribute('data-on')")" "true"

fresh; team_with_council
send "build the feature"; ab wait 4000 >/dev/null
check "Council holds the reporter back until the reviewers approve, sending the lead back once" "$(kinds)" "plan,worker,worker,worker,convene,review,review,revise,review,review,final"
check "the reporter is told the council approved, and in which round" "$(js 'window.__fake.finalPrompt')" "The council approved the work in round 2"
check "the pipeline shows the reviewers by lens" "$(js "document.querySelector('.team-pipeline')?.textContent ?? ''")" "Council · layout"
check "the council line reports the outcome" "$(js "document.querySelector('.team-council')?.textContent ?? ''")" "approved in round 2"

fresh
ab eval "const k='nova.desktop.settings.v1'; const s=JSON.parse(localStorage.getItem(k)); s.team={...(s.team||{}), council:{targetScore:9, maxRounds:2, reviewers:'auto'}}; localStorage.setItem(k, JSON.stringify(s))" >/dev/null
ab open "$URL" >/dev/null; ab wait 1500 >/dev/null
team_with_council; ab eval "window.__fake.silent = true" >/dev/null
send "build the feature"; ab wait 4000 >/dev/null
check "reviewers that return no score never approve; the run stops at max rounds" "$(kinds)" "convene,review,review,revise,review,review,final"
check "the reporter is told it is not approved and must not claim completion" "$(js 'window.__fake.finalPrompt')" "did NOT approve the work"
check "the council line says it was not approved" "$(js "document.querySelector('.team-council')?.textContent ?? ''")" "not approved after 2 rounds"

check "no page errors" "$(ab errors | head -3)" ""
exit $fail
