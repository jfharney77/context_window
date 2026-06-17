// Shared presentation constants + helpers used across the visualizer components.

export const CATEGORY_META = {
  system: { label: 'System prompt', color: '#8b5cf6' },
  human: { label: 'Human turns', color: '#3b82f6' },
  ai: { label: 'AI responses', color: '#10b981' },
  tool_call: { label: 'AI tool calls', color: '#f59e0b' },
  tool_result: { label: 'Tool results', color: '#ef4444' },
  other: { label: 'Other', color: '#6b7280' },
  summary: { label: 'Summary block', color: '#ec4899' },
  free: { label: 'Free space', color: '#1f2937' },
}

export const TOKEN_COLORS = ['#1d3a5f', '#3a1d5f', '#1d5f3a', '#5f3a1d', '#5f1d3a']

export function fmt(n) {
  return n?.toLocaleString() ?? '?'
}

// Width of one bar segment as a CSS percentage. The minimum visible size is
// enforced in CSS (`.seg { min-width }`) so even tiny/zero-token messages stay
// clickable; this just maps tokens → share of the window.
export function segWidth(tokens, windowTokens) {
  if (!windowTokens) return '0%'
  return `${(100 * tokens) / windowTokens}%`
}
