// The one Claude model every AI feature in the ERP uses (packing-slip reader,
// order reader, receipt reader, lot-number OCR, chat widget). Anthropic retires
// models on a schedule — when that happens, change it here only.
// Current models: https://docs.claude.com/en/docs/about-claude/models/overview
export const AI_MODEL = 'claude-sonnet-5-5'

// All the text Claude sent back, joined. Newer models can put other blocks
// (e.g. thinking) ahead of the text, so never read just content[0].
export function replyText(data) {
  return (data?.content || [])
    .filter(b => b.type === 'text' && b.text)
    .map(b => b.text)
    .join('\n')
    .trim()
}

// Pull the JSON object out of a reply (ignores ```json fences or any words
// around it). Throws a readable error instead of "Unexpected end of JSON input".
export function replyJSON(data) {
  if (data?.stop_reason === 'max_tokens') throw new Error('AI reply was cut off (too long). Try fewer slips at once.')
  const text = replyText(data)
  if (!text) throw new Error('Empty response from AI. Please try again.')
  const m = text.replace(/```json|```/gi, '').match(/\{[\s\S]*\}/)
  if (!m) throw new Error('AI did not return JSON. Please try again.')
  return JSON.parse(m[0])
}
