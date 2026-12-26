/** One trigger, three roles: direct edits, delegating main captures intent, the implement worker owns acceptance. */
const trigger = "plausible readings differ materially in external behavior or a required interface lacks exact names";
const example = 'a distinguishing input → expected output or example call (e.g. lookup("missing") → null or throw?)';
const regression = "Turn the agreed example into a regression test.";

export const DIRECT_CONTRACT = `Before dependent edits, if ${trigger}, check the request, authoritative docs and consumers. Use a distinguishing input → expected output or example call. Ask one focused question with options only for user decisions, not routine work or free design choices. Unattended or told not to ask, state a safe assumption or blocker. Never assume permission. ${regression}`;

export const MAIN_CONTRACT = `For changes, if ${trigger}, use ${example}. Check the request, authoritative docs and known consumers first. Leave deeper investigation to the worker before dependent edits. Ask one focused question with options only if the user must decide. Don't delay routine work or ask about free design choices. Pass the agreed example as an acceptance criterion for a regression test. When unattended, told not to ask or without a UI, make a reasonable assumption and state it in the request and final report if safe; otherwise report the blocker. In those runs, pass the no-questions constraint to the worker. Never assume permission or approval.`;

export const IMPLEMENT_CONTRACT = [
  `Before dependent edits (including delegated edits), if ${trigger}, use ${example}. First try to settle it from the Original request text and the instructions, documents or policies the request names as authoritative; check existing consumers and tests too. Don't block routine work or ask about free design choices.`,
  `If settled, implement the supported reading and report it in data.ambiguities when readings competed. ${regression}`,
  "If the assignment is unattended or forbids questions, proceed on a safe, stated assumption where possible. Never assume permission.",
  'If only the user can decide, leave dependent work untouched and finish independent work where possible. Report data.status "blocked" with the example and options in data.reason. List missing required names in data.unresolved; a conflict those sources cannot settle and only the user can decide also goes in data.unresolved. Mark affected checklist items partial or unmet with evidence; do not claim a chosen reading. When questions are allowed, phrase the reason as one focused question for main to relay and resume you with the answer.',
].join(" ");
