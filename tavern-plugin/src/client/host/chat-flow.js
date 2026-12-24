function installTavernHostChatFlow(slots, renderFlow) {
	const key = 'conversation.chat.flow'
	return slots.inject(key, function () {
		let activeEntry = null, dispose = null, installing = false, stopped = false
		function detach() {
			const current = dispose
			dispose = null
			activeEntry = null
			if (current) current()
		}
		function install() {
			if (stopped || installing || (activeEntry && slots.entries(key).includes(activeEntry))) return
			installing = true
			try {
				detach()
				const entries = slots.entries(key).filter(entry => entry.component)
				const expanded = entry => entry.children ?? entry.options?.children
				const native = entries.find(entry => expanded(entry)?.['conversation.chat.node']) || entries[0]
				if (!native) return
				// entries() returns read-only snapshots of host entries; assigning native.component
				// neither changes the live entry nor bumps the slot version. Register an earlier
				// single-slot occupant instead so the host's own render path and version notify
				// carry Tavern's flow.
				const registration = { name: key, priority: -1, registrant: 'dsh-tavern' }
				for (const field of ['inject', 'store', 'locale']) {
					const value = native[field] !== undefined ? native[field] : native.options?.[field]
					if (value !== undefined) registration[field] = value
				}
				dispose = slots.register(registration, function TavernHostChatFlow(props) {
					return renderFlow(props, () => React.createElement(native.component, props))
				})
				activeEntry = native
			} finally { installing = false }
		}
		const unsubscribe = typeof slots.subscribe === 'function' ? slots.subscribe(key, install) : () => {}
		function stop() {
			if (stopped) return
			stopped = true
			try { unsubscribe() } finally { detach() }
		}
		try { install() } catch (error) { stop(); throw error }
		return stop
	})
}
