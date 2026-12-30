// Shared by both client bundles. A manual refresh supersedes a pending read.
// Timer ticks skip busy pages and hidden tabs never keep polling the server.
function pagePoll(read, apply, fail) {
  let active = false
  let request = null
  const cancel = () => {
    request?.abort()
    request = null
  }
  const reload = async () => {
    if (!active) return
    cancel()
    const current = new AbortController()
    request = current
    try {
      const value = await read(AbortSignal.any([current.signal, AbortSignal.timeout(10000)]))
      if (request === current) apply(value)
    } catch (err) {
      if (request === current) fail(err.message)
    } finally {
      if (request === current) request = null
    }
  }
  const tick = () => {
    if (document.hidden) cancel()
    else if (!request) void reload()
  }
  const start = ms => {
    active = true
    tick()
    const timer = ms ? setInterval(tick, ms) : null
    document.addEventListener('visibilitychange', tick)
    return () => {
      active = false
      cancel()
      clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }
  return { start, reload, cancel }
}

function usePagePoll(read, ms) {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const poll = useMemo(() => pagePoll(read, value => {
    setData(value)
    setError('')
  }, setError), [read])
  useEffect(() => poll.start(ms), [poll, ms])
  const replace = useCallback(value => { poll.cancel(); setData(value) }, [poll])
  return { data, error, setError, replace, reload: poll.reload }
}
