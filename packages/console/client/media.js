// Video and audio in a chat's side panel. dsh's document preview opens every file there and picks a
// renderer by extension (Markdown, code, HTML, PDF, Office, images); this adds one for media files,
// played from the bytes the preview has already read (up to the host's file size limit).
const MEDIA_ID = '@daemon/console/media'
const MEDIA_TYPES = {
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac',
}

STYLES.push(`
.dmm { box-sizing: border-box; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; height: 100%; min-height: 160px; padding: 16px; }
.dmm video { display: block; width: 100%; max-height: 100%; border-radius: var(--dsw-radius-sm); background: #000; }
.dmm audio { width: min(520px, 100%); }
.dmm .dmp-meta { text-align: center; }
`)

/** The media type of the file a preview address names, or undefined when it is not media. */
function mediaType(resourceAddress) {
  let path = String(resourceAddress || '')
  try { path = decodeURIComponent(path) } catch {}
  const name = path.split(/[?#]/)[0].replace(/\\/g, '/').split('/').pop().toLowerCase()
  return MEDIA_TYPES[name.slice(name.lastIndexOf('.') + 1)]
}

function MediaBody({ content, resourceAddress }) {
  const type = mediaType(resourceAddress)
  const data = content && content.kind === 'bytes' ? content.data : null
  const [failed, setFailed] = useState(false)
  const url = useMemo(() => (data && type ? URL.createObjectURL(new Blob([data], { type })) : null), [data, type])
  useEffect(() => () => { if (url) URL.revokeObjectURL(url) }, [url])
  useEffect(() => { setFailed(false) }, [url])
  if (!url) return h('div', { className: 'dmm' }, h('p', { className: 'dmp-meta' }, type ? 'Reading the file…' : 'This file is not audio or video.'))
  const media = type.startsWith('video/')
    ? h('video', { key: url, src: url, controls: true, playsInline: true, preload: 'metadata', onError: () => setFailed(true) })
    : h('audio', { key: url, src: url, controls: true, preload: 'metadata', onError: () => setFailed(true) })
  return h('div', { className: 'dmm' }, media,
    failed ? h('p', { className: 'dmp-meta', role: 'alert' }, 'This browser cannot play this file (' + type + '). Download it to play it elsewhere.') : null)
}

/** Adds the media renderer to dsh's document preview, when the app has one. */
function registerMedia(ctx) {
  ctx.inject(['documentPreviews'], (preview) => {
    const extensions = Object.keys(MEDIA_TYPES)
    preview.effect(() => preview.documentPreviews.register({
      id: MEDIA_ID, extensions, binaryExtensions: extensions, priority: 'extension', title: () => 'Player', loading: 'bytes-complete', wrap: false,
    }), 'daemon-console: media preview')
    preview.slots.inject('sidebar.right.tab.document', () => preview.slots.register({ name: 'sidebar.right.tab.document', key: MEDIA_ID }, MediaBody))
  })
}
