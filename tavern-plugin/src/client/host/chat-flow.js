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
				const nativeChildren = expanded(native)
				// Register an earlier single-slot occupant so the host's own render
				// path and version notify carry Tavern's flow without mutating the
				// native registration. On hosts that expose live entries, share the
				// native child declarations with the wrapper so the renderer still
				// binds renderSlot (conversation.chat.node); registering the same
				// children again would be rejected as a duplicate declaration.
				const registration = { name: key, priority: -1, registrant: 'dsh-tavern' }
				for (const field of ['inject', 'store', 'locale']) {
					const value = native[field] !== undefined ? native[field] : native.options?.[field]
					if (value !== undefined) registration[field] = value
				}
				const TavernHostChatFlow = function (props) {
					return renderFlow(props, () => React.createElement(native.component, props))
				}
				const registeredDispose = slots.register(registration, TavernHostChatFlow)
				const wrapper = slots.entries(key).find(entry => entry !== native && entry.component === TavernHostChatFlow)
				let sharedChildren = false
				if (wrapper && nativeChildren !== undefined) {
					try {
						wrapper.children = nativeChildren
						sharedChildren = wrapper.children === nativeChildren
					} catch {}
				}
				dispose = () => {
					// Do not let disposing the wrapper release the native entry's
					// child declarations.
					if (sharedChildren && wrapper && wrapper.children === nativeChildren) {
						try { delete wrapper.children } catch {}
					}
					registeredDispose()
				}
				activeEntry = wrapper || native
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
