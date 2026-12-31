// The page Orca shows in its sidebar. It only connects the controller to the page and to Orca.
import { Idiomorph } from '../../vendor/idiomorph/idiomorph.esm.js'
import { createController } from './controller.ts'
import { INITIAL, type PanelModel, type Press } from './model.ts'
import { stylesWith } from './styles.ts'
import { view } from './view.ts'

const TOKEN_FIELD = 'token'
/** How often the time to a merge is counted down. */
const REDRAW_MS = 30_000

const style = document.createElement('style')
style.textContent = stylesWith(new URL('../../vendor/geist/Geist-Variable.woff2', import.meta.url).href)
document.head.append(style)
document.documentElement.lang = 'en-GB'
const root = document.createElement('main')
root.tabIndex = -1
root.ariaLabel = 'Mergify'
document.body.append(root)

let drawn: PanelModel = INITIAL

function draw(model: PanelModel): void {
  drawn = model
  const hadField = document.getElementById(TOKEN_FIELD) !== null
  const focused = root.contains(document.activeElement) ? document.activeElement : null
  // Changes only what differs, so that focus stays and what changes can move.
  Idiomorph.morph(root, view(model, Date.now()).markup, {
    morphStyle: 'innerHTML',
    callbacks: {
      // Which rows are open is up to whoever reads them.
      beforeAttributeUpdated: (name) => name !== 'open',
      beforeNodeMorphed: (before, after) => {
        // What has been typed is the field's own: the markup never holds the token.
        if (before instanceof HTMLInputElement && after instanceof HTMLInputElement) {
          before.setAttribute('aria-invalid', after.getAttribute('aria-invalid') ?? 'false')
          return false
        }
        // A choice stays as it was made until it is answered.
        if (before instanceof HTMLSelectElement && after instanceof HTMLElement && after.ariaDisabled === 'true') {
          before.ariaDisabled = 'true'
          return false
        }
        return true
      }
    }
  })
  // Once answered, it is what is set.
  for (const select of root.querySelectorAll('select:not([aria-disabled])')) {
    const set = select.querySelector<HTMLOptionElement>('option[selected]')
    if (set) set.selected = true
  }
  const field = document.getElementById(TOKEN_FIELD)
  if (field && !hadField) field.focus()
  // The button that was pressed may be gone: the keyboard goes on from the top of the panel, not of the page.
  else if (focused && !focused.isConnected) root.focus()
}

const controller = createController({
  request: (name, input, options) => orca.plugin.request(name, input as never, options),
  openExternal: async (url) => (orca.shell ? orca.shell.openExternal(url) : { opened: false }),
  draw,
  schedule: (run, delayMs) => void setTimeout(run, delayMs)
})

root.addEventListener('click', ({ target }) => {
  const pressed = target instanceof Element ? target.closest<HTMLElement>('[data-press]') : null
  if (!pressed?.dataset.press || pressed.getAttribute('aria-disabled') === 'true') return
  void controller.press(JSON.parse(pressed.dataset.press) as Press)
})
// It does not bubble. What a row opens to is asked for when it is first opened.
root.addEventListener(
  'toggle',
  ({ target }) => {
    if (target instanceof HTMLDetailsElement && target.open && target.dataset.opens) void controller.press(JSON.parse(target.dataset.opens) as Press)
  },
  { capture: true }
)
root.addEventListener('input', ({ target }) => {
  if (target instanceof HTMLInputElement && target.id === TOKEN_FIELD) controller.typed(target.value)
})
root.addEventListener('change', ({ target }) => {
  if (target instanceof HTMLSelectElement) void controller.changeSetting(target.name, target.value)
})
root.addEventListener('submit', (event) => {
  event.preventDefault()
  void controller.submitToken()
})

orca.plugin.on('state.changed', controller.show)
orca.plugin.on('pull-request.merged', controller.merged)
setInterval(() => draw(drawn), REDRAW_MS)
draw(drawn)
void controller.load()
