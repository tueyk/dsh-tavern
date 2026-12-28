// The operation journal describes the latest run. Each side's eligibility
// needs its own checkpoint because a later run can include just one side.
// Host settings and plugin policies share this journal. Settings-derived sides
// are marked `plugin: false`; an explicit plugin side wins over its settings.
export function composeCompactionStrategy(host, plugin) {
  const pick = side => plugin?.[side]
    ? { ...plugin[side], plugin: true }
    : { ...host[side], plugin: false }
  return { foreground: pick('foreground'), background: pick('background') }
}

export function sidePolicyKey(policy) {
  if (!policy) return JSON.stringify(policy)
  const { plugin: _plugin, ...rest } = policy
  return JSON.stringify(rest)
}

export function sidePolicy(strategy, defaults, side) {
  const override = strategy?.[side === 'foreground' ? 'foreground' : 'background']
  return override ? { ...override, plugin: override.plugin !== false } : defaults
}

export function sideCheck(state, { side, policy, sessionId, target, branch, rounds }) {
  const key = sidePolicyKey(policy)
  const previous = state.sideChecks?.[side]
  if (previous?.key === key && previous.sessionId === sessionId && previous.branch === branch) {
    if (previous.target === target) return previous
    if (!previous.target) return { ...previous, target }
  }
  const checked = { key, sessionId, target, branch, baseline: rounds }
  if (!previous && !policy.plugin) {
    // Carry over the per-side checkpoints saved by the settings-based fork
    // before the upstream plugin journal was merged. Foreground used
    // policyKey/baseline; background used its own pair.
    const legacyKey = side === 'background' ? (state.backgroundPolicyKey ?? state.policyKey) : state.policyKey
    const legacyBaseline = side === 'background' ? (state.backgroundBaseline ?? state.baseline) : state.baseline
    if (legacyKey === key && state.sessionId === sessionId && state.branch === branch) {
      checked.baseline = legacyBaseline || rounds
      const old = state.operation
      if (target && old?.[side + 'SessionId'] === target && ['succeeded', 'failed'].includes(old[side]?.status)) {
        checked.last = { status: old[side].status, rounds: old.rounds || rounds, afterPercent: old.afterPercent }
      }
    }
  }
  return checked
}

export function sideEligible(check, policy, rounds, pressure) {
  const fresh = rounds.filter(key => !check.baseline.includes(key))
  const last = check.last
  if (last?.status === 'failed' && rounds.filter(key => !last.rounds.includes(key)).length < (policy.mode === 'rounds' ? policy.rounds : 1)) return false
  if (policy.mode === 'rounds') return fresh.length >= policy.rounds
  if (policy.mode !== 'percent' || !(pressure >= policy.percent)) return false
  return last?.status !== 'succeeded' || fresh.length > 0 || pressure > (last.afterPercent ?? pressure)
}

export function recordSideCheck(state, operation, side) {
  const check = state.sideChecks?.[side]
  const receipt = operation[side]
  if (!check || operation.sidePolicyKeys?.[side] !== check.key || operation[side + 'SessionId'] !== check.target
    || !['succeeded', 'failed'].includes(receipt?.status)) return state
  const rounds = operation.rounds
  return { ...state, sideChecks: { ...state.sideChecks, [side]: {
    ...check,
    baseline: receipt.status === 'succeeded' ? rounds : check.baseline,
    last: { status: receipt.status, rounds, afterPercent: operation.afterPercent },
  } } }
}
