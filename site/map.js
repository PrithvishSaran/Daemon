// The 24-hour dial: the hand moves to each event of daemon's day (window.DAEMON_DAY, written by the page),
// lights it, its category and its caption, then holds. Hours keep counting past midnight, so the hand only
// goes forward and the day counter climbs. Under reduced motion, or if GSAP did not load, the dial stays
// static and the events show as a list instead.
(() => {
  const fig = document.getElementById('fig')
  const day = window.DAEMON_DAY
  if (!window.gsap || !day || matchMedia('(prefers-reduced-motion: reduce)').matches) return
  fig.classList.remove('static')

  const $ = id => document.getElementById(id)
  const C = 260, R = 196, RI = 150
  const hand = $('hand'), lit = $('lit'), clock = $('clock'), dayText = $('day'), say = $('say'), step = $('step'), ctl = $('ctl')
  const tags = [...document.querySelectorAll('.tags li')]
  const evs = day.map((_, i) => $('ev-' + i))

  const pad = n => String(n).padStart(2, '0')
  const angle = h => (h % 24) / 24 * 2 * Math.PI - Math.PI / 2
  /** Draws the hand, the clock and the lit self-check arc for a running hour count (0 = 00:00 of day 1). */
  const show = total => {
    const h = total % 24, a = angle(h)
    hand.setAttribute('x1', C + (RI + 10) * Math.cos(a))
    hand.setAttribute('y1', C + (RI + 10) * Math.sin(a))
    hand.setAttribute('x2', C + (R - 4) * Math.cos(a))
    hand.setAttribute('y2', C + (R - 4) * Math.sin(a))
    const m = Math.round(h * 60) % 1440
    clock.textContent = pad(Math.floor(m / 60)) + ':' + pad(m % 60)
    dayText.textContent = 'day ' + (Math.floor(total / 24) + 1) + ', in the background'
    const sweep = h / 24 * 2 * Math.PI
    if (sweep < 0.01) { lit.setAttribute('d', ''); return }
    const x = C + RI * Math.cos(a), y = C + RI * Math.sin(a)
    lit.setAttribute('d', 'M' + C + ' ' + (C - RI) + ' A' + RI + ' ' + RI + ' 0 ' + (sweep > Math.PI ? 1 : 0) + ' 1 ' + x + ' ' + y)
  }

  const t = { hours: day[0].hour }
  show(t.hours)
  let base = 0
  /** One day as a timeline; at its end the next day is built from where the hand stopped. */
  const buildDay = () => {
    evs.forEach(e => e.classList.remove('done'))
    const tl = gsap.timeline({ onComplete: () => { base += 24; current = buildDay() } })
    day.forEach((ev, i) => {
      if (i > 0) tl.to(t, { hours: base + ev.hour, duration: Math.max(0.7, (ev.hour - day[i - 1].hour) * 0.22), ease: 'power2.inOut', onUpdate: () => show(t.hours) })
      tl.call(() => {
        evs.forEach((e, j) => { e.classList.toggle('on', j === i); if (j === i) e.classList.add('done') })
        tags.forEach(tag => tag.classList.toggle('on', tag.dataset.tag === ev.tag))
        step.textContent = (i + 1) + '/' + day.length
        say.textContent = ev.say
        gsap.fromTo(say, { opacity: 0, y: 4 }, { opacity: 1, y: 0, duration: 0.25, ease: 'power2.out' })
      }).to({}, { duration: 3.4 })
    })
    tl.call(() => evs.forEach(e => e.classList.remove('on')))
      .to(t, { hours: base + 24 + day[0].hour, duration: 1.4, ease: 'power2.inOut', onUpdate: () => show(t.hours) })
    if (paused) tl.pause()
    return tl
  }

  let paused = false
  let current = buildDay()
  ctl.addEventListener('click', () => {
    paused = !paused
    paused ? current.pause() : current.resume()
    ctl.textContent = paused ? 'Play' : 'Pause'
    ctl.setAttribute('aria-pressed', String(paused))
  })
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) current.pause(); else if (!paused) current.resume()
  })
})()
