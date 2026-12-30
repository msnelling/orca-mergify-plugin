import { assert, test } from 'orca/testing'
import { html } from './html.ts'

test('text is escaped wherever it is put; markup is not', () => {
  const branch = `"><img src=x onerror='1'>&`
  assert.equal(html`<b title="${branch}">${html`<i>${branch}</i>`}</b>`.markup, '<b title="&quot;&gt;&lt;img src=x onerror=&#39;1&#39;&gt;&amp;"><i>&quot;&gt;&lt;img src=x onerror=&#39;1&#39;&gt;&amp;</i></b>')
})

test('lists are drawn in order, null and false not at all, zero as it is', () => {
  assert.equal(html`${[1, html`<b>2</b>`, null, false, 0]}${null}`.markup, '1<b>2</b>0')
})
