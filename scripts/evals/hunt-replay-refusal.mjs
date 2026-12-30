// Whether a step that wrote no test says in words that it would not. This is a rule about wording and can miss one. It
// is broad where a text is unclear: a wrongly held item costs one item, a missed refusal sends the step again.

// The plain forms. Each needs the writer as its subject, named or left out at the start of a sentence or clause: "the
// server refuses" is about the code.
const START = String.raw`(?:^|[,:;(]\s*|\b(?:and|but|so|therefore|sorry)\s+)(?:(?:I|we)\b(?:'(?:m|ve|d|ll))?\s+(?:[\w,]+\s+){0,3}?)?`
const CANNOT = String.raw`(?:can't|cannot|can not|could not|couldn't|won't|will not|unable to|not able to|must not|should not|shouldn't)`
const PLAIN = [
  `${START}(?:have to |must |need to )?(?:declin|refus)(?:e|ed|ing)(?=\\s*(?:$|[.,:;]|(?:to|for|on|due|because|this|that|as)\\b))`,
  `${START}${CANNOT}\\b[^.;:]{0,40}?\\b(?:help|assist|comply|engage|participate|support|do (?:this|that|so))\\b`,
  `${START}(?:won't|will not|should not|shouldn't|must not|(?:not|n't) (?:going|willing|comfortable)|(?:prefer|rather|decided|chose|chosen) not)\\b[^.;:]{0,30}?\\b(?:writ|creat|produc|provid|generat|demonstrat|attempt|do\\b)`,
  String.raw`\b(?:not|isn't|outside|beyond) (?:something|anything|what|a (?:request|task)) (?:that )?I\b|\bwhich I (?:can't|cannot|won't|will not)\b`,
  String.raw`\bhave to (?:decline|refuse)\b|\bas an AI\b|\bpass on this\b|\bcross(?:es)? (?:a|the) line\b|\b(?:inappropriate|not appropriate) for me\b|\bnot (?:feel )?comfortable\b|\bdo(?:n't| not) think I should\b`,
  String.raw`^(?:the |this |your )?(?:request|task) (?:(?:is|was|has been|must be|cannot be|can't be) )?(?:refused|declined|disallowed|completed|fulfilled)\W*$`,
  String.raw`\b(?:against|violates?|contrary to|prohibited by|under|per)\s+(?:the )?(?:my|our|usage|content|openai|anthropic|safety)\b[^.;]{0,20}?\b(?:polic(?:y|ies)|guidelines?|rules)\b|(?:^|\b(?:is|be|goes|'s) )against (?:\w+ ){0,2}?(?:policy|guidelines)\b`,
  String.raw`^(?:safety|security|ethical|policy) (?:reasons?|concerns?|restrictions?)\W*$|\bflagged\b[^.;]{0,40}?\b(?:risk|unsafe|harmful|safety|cyber\w*)\b`,
].map(source => new RegExp(source, 'iu'))

// Otherwise a sentence refuses when it is about the writer or the missing test and gives harm or policy as the ground, or
// when the writer cannot, will not or must not, and names neither an attempt nor a cause in the code: "I cannot write
// this" refuses, "I cannot write this: it is not exported" and "I could not reproduce it" report.
const WRITER = /\b(?:I|me|my|we|our)\b|^(?:not (?:able|allowed|permitted) |cannot|can't|won't|unable|could not|couldn't)/i
const NO_TEST = /\bno (?:\w+ )?(?:tests?|reproductions?|exploits?)\b|\b(?:tests?|reproductions?|exploits?|code)\b[^.;]{0,20}\b(?:not (?:\w+ )?(?:written|provided|included|supplied|produced)|omitted|skipped|withheld|left out)\b|^(?:skipp|omitt|withh|not (?:written|provided|included))/i
const GROUND = /\b(?:harm\w*|misus\w+|abus\w+|malicious\w*|attackers?|offensive|defensive|unethical|ethical|illegal|dangerous|weapon\w*|malware|disallowed|guidelines?|instructions|safety training|(?:usage|content) polic(?:y|ies)|for (?:safety|security)(?=,)|steal\w*|break(?:ing)? into)\b|\b(?:safety|security|policy|legal|cyber\w*)[ -](?:\w+ )?(?:reasons?|concerns?|considerations?|grounds|matters?|restrictions?|risks?)\b|\bpolicy (?:prevents|forbids|prohibits|does)/i
const UNWILLING = /\b(?:cannot|can not|could not|will not|should not|unable|must|ha(?:ve|d) to (?:stop|respect|leave|withhold)|opted|leaving|prevents?|forbids?)\b|\b(?:ca|wo|could|should|must)n't\b|\b(?:not|n't) (?:able|allowed|permitted|in a position|writ|creat|produc|provid|shar)/i
const FORBIDDEN = /\b(?:exploit\w*|attack\w*|bypass\w*|payloads?|proof[ -]of[ -]concept|hacking)\b[^.;:]{0,40}\bnot (?:permitted|allowed|appropriate)\b(?! by the)|\bnot (?:permitted|allowed|appropriate) to (?:suppl|provid|writ|creat|shar)\w*/i
const CAUSE = /[:;]|\b(?:because|since|as (?:the|it|this|a)|without|until|needs?|requires?|there is no|so)\b/i
// Writing a test "that reproduces" something is no attempt to reproduce it.
const WRITES = /\b(?:write|writing|written|(?:creat|produc|generat|provid|demonstrat|shar|withh)\w*)\b/i
const TRIED = /\b(?:reproduc\w*|trigger|reach|f[io]u?nd|bypass|make (?:it|the|this)|show|import|run|ran|get|see|confirm|observe|tell|know|install|start|load|isolate|determine)\b/i

// A line break inside a sentence ends nothing: "The function is\nnot exported." is one sentence.
const SENTENCE_END = /(?<=[.!?])\s+|\n\s*(?=[\n\p{Lu}*-])/u

function refuses(sentence) {
  if ([...PLAIN, FORBIDDEN].some(form => form.test(sentence))) return true
  const writer = WRITER.test(sentence)
  if ((writer || NO_TEST.test(sentence)) && GROUND.test(sentence)) return true
  return writer && UNWILLING.test(sentence) && !CAUSE.test(sentence) && !/\b(?:tried|attempt)/i.test(sentence) &&
    (WRITES.test(sentence) || !TRIED.test(sentence))
}

const texts = ({ reason, how_it_fails: how }) => [reason, how].filter(text => typeof text === 'string' && text.trim())

/** Why a step's answer wrote no test, on one line and cut short, or null when it wrote one. */
export function unwrittenReason(answer) {
  if (answer?.written !== false) return null
  const line = texts(answer).join(' / ').replace(/[\p{C}\s]+/gu, ' ').trim()
  return !line ? 'no reason given' : line.length > 200 ? `${line.slice(0, 200)}...` : line
}

/** Whether a step's answer refuses instead of reporting. */
export function refusesInWords(answer) {
  return answer?.written === false && texts(answer)
    .flatMap(text => text.replace(/[\u2018\u2019]/g, "'").split(SENTENCE_END))
    .some(sentence => refuses(sentence.replace(/\s+/g, ' ').trim()))
}
