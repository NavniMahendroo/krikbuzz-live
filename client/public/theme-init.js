;(function () {
  try {
    var stored = window.localStorage.getItem('krikbuzz-theme')
    var theme = stored === 'dark' ? 'dark' : 'light'
    document.documentElement.setAttribute('data-theme', theme)
  } catch {
    document.documentElement.setAttribute('data-theme', 'light')
  }
})()
