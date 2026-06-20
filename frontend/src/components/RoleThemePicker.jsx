import { useState } from 'react'

const PRESETS = {
  default: {
    system: '#8b5cf6',
    human: '#3b82f6',
    ai: '#10b981',
    tool_call: '#f59e0b',
    tool_result: '#ef4444',
    other: '#6b7280',
    free: '#1f2937',
  },
  claude: {
    system: '#d97706',
    human: '#7c3aed',
    ai: '#cc6633',
    tool_call: '#b45309',
    tool_result: '#92400e',
    other: '#6b7280',
    free: '#1c1917',
  },
  gpt: {
    system: '#0ea5e9',
    human: '#6366f1',
    ai: '#22c55e',
    tool_call: '#eab308',
    tool_result: '#f97316',
    other: '#9ca3af',
    free: '#111827',
  },
  highContrast: {
    system: '#ffffff',
    human: '#facc15',
    ai: '#4ade80',
    tool_call: '#fb923c',
    tool_result: '#f87171',
    other: '#94a3b8',
    free: '#000000',
  },
}

const ROLES = ['system', 'human', 'ai', 'tool_call', 'tool_result', 'other', 'free']
const ROLE_LABELS = {
  system: 'System', human: 'Human', ai: 'AI', tool_call: 'Tool call',
  tool_result: 'Tool result', other: 'Other', free: 'Free',
}

export default function RoleThemePicker({ theme, onChange }) {
  const [open, setOpen] = useState(false)

  function applyPreset(name) {
    onChange({ ...PRESETS[name] })
  }

  return (
    <div className="theme-picker">
      <button
        type="button"
        className="ghost export-btn"
        onClick={() => setOpen((v) => !v)}
        title="Customise role colours"
      >
        🎨 Role colours
      </button>

      {open && (
        <div className="theme-panel">
          <div className="theme-presets">
            {Object.keys(PRESETS).map((name) => (
              <button
                key={name}
                type="button"
                className="ghost"
                style={{ fontSize: 12, padding: '3px 8px' }}
                onClick={() => applyPreset(name)}
              >
                {name === 'default' ? 'Default' :
                 name === 'claude' ? 'Claude' :
                 name === 'gpt' ? 'GPT' : 'High contrast'}
              </button>
            ))}
          </div>
          <div className="theme-swatches">
            {ROLES.map((role) => (
              <label key={role} className="theme-swatch-row">
                <span className="theme-swatch-label">{ROLE_LABELS[role]}</span>
                <input
                  type="color"
                  value={theme[role] || PRESETS.default[role]}
                  onChange={(e) => onChange({ ...theme, [role]: e.target.value })}
                  className="theme-color-input"
                />
                <span
                  className="theme-swatch-preview"
                  style={{ background: theme[role] || PRESETS.default[role] }}
                />
              </label>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
