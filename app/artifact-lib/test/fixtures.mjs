// Artifacts like the ones Dan is asked for (the "done when" list): a calculator, a chart,
// a formatted document, plus one of every other type and one that tries to break out.
export const calculator = `import { useState } from 'react'

export default function Calculator() {
  const [display, setDisplay] = useState('0')
  const [acc, setAcc] = useState(null)
  const [op, setOp] = useState(null)
  const [fresh, setFresh] = useState(true)
  const apply = (a, b, o) => o === '+' ? a + b : o === '-' ? a - b : o === '×' ? a * b : o === '÷' ? a / b : b
  const digit = d => { setDisplay(fresh || display === '0' ? d : display + d); setFresh(false) }
  const operate = o => {
    const v = parseFloat(display)
    const next = acc === null ? v : apply(acc, v, op)
    setAcc(next); setDisplay(String(next)); setOp(o); setFresh(true)
  }
  const equals = () => { if (op) { const r = apply(acc, parseFloat(display), op); setDisplay(String(r)); setAcc(null); setOp(null); setFresh(true) } }
  const keys = ['7','8','9','÷','4','5','6','×','1','2','3','-','0','C','=','+']
  const press = k => /\\d/.test(k) ? digit(k) : k === 'C' ? (setDisplay('0'), setAcc(null), setOp(null)) : k === '=' ? equals() : operate(k)
  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-100">
      <div className="w-72 rounded-2xl bg-slate-900 p-4 shadow-xl">
        <div id="display" className="mb-4 rounded-lg bg-slate-800 px-4 py-3 text-right text-3xl font-mono text-white">{display}</div>
        <div className="grid grid-cols-4 gap-2">
          {keys.map(k => <button key={k} data-key={k} onClick={() => press(k)} className="rounded-lg bg-sky-500 py-3 text-xl font-semibold text-white hover:bg-sky-400">{k}</button>)}
        </div>
      </div>
    </div>
  )
}
`

export const calculatorV2 = calculator.replace('bg-sky-500', 'bg-violet-500').replace('w-72', 'w-80')

export const chart = `import { LineChart, Line, XAxis, YAxis, Tooltip, CartesianGrid, ResponsiveContainer } from 'recharts'
import { TrendingUp } from 'lucide-react'

const data = [
  { month: 'Jan', sales: 120 }, { month: 'Feb', sales: 180 }, { month: 'Mar', sales: 150 },
  { month: 'Apr', sales: 240 }, { month: 'May', sales: 300 }, { month: 'Jun', sales: 280 },
]

export default function SalesChart() {
  return (
    <div className="p-6">
      <h1 className="flex items-center gap-2 text-2xl font-bold text-slate-800"><TrendingUp /> Sales, first half</h1>
      <div style={{ width: '100%', height: 320 }}>
        <ResponsiveContainer>
          <LineChart data={data}>
            <CartesianGrid strokeDasharray="3 3" />
            <XAxis dataKey="month" />
            <YAxis />
            <Tooltip />
            <Line type="monotone" dataKey="sales" stroke="#0ea5e9" strokeWidth={3} />
          </LineChart>
        </ResponsiveContainer>
      </div>
    </div>
  )
}
`

export const documentMd = `# Quarterly report

A **formatted** document with a table, a list and some code.

| Quarter | Revenue | Growth |
|---|---:|---:|
| Q1 | £120k | 4% |
| Q2 | £150k | 25% |

- First point
- Second point

\`\`\`python
def hello(name):
    return f"Hello, {name}"
\`\`\`

\`\`\`mermaid
graph LR
  A[Plan] --> B[Build] --> C[Ship]
\`\`\`
`

export const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 120"><rect x="10" y="10" width="180" height="100" rx="14" fill="#38bdf8"/><text x="100" y="70" font-size="24" text-anchor="middle" fill="#0b1324">Dan</text></svg>`

export const mermaid = `sequenceDiagram
  User->>Dan: Make me a chart
  Dan-->>User: Here it is`

export const code = `fn main() {
    let name = "Dan";
    println!("Hello, {name}!"); // <script>alert(1)</script>
}`

export const html = `<!doctype html><html><body style="font-family:sans-serif"><h1 id="t">Plain HTML</h1><script>document.getElementById('t').textContent += ' with script'</script></body></html>`

/** Tries every way out of the sandbox and writes down what happened. */
export const escape = `import { useEffect, useState } from 'react'
export default function Escape() {
  const [log, setLog] = useState([])
  useEffect(() => {
    const out = []
    const tryIt = async (name, fn) => { try { await fn(); out.push(name + ': OPEN') } catch (e) { out.push(name + ': blocked') } }
    ;(async () => {
      await tryIt('fetch', () => fetch('https://example.com/').then(r => r.text()))
      await tryIt('parent', () => { if (window.parent.document.title === undefined) throw 0 })
      await tryIt('storage', () => { localStorage.setItem('x', '1') })
      await tryIt('cookie', () => { document.cookie = 'a=1'; if (!document.cookie.includes('a=1')) throw 0 })
      await tryIt('tauri', () => { if (!window.__TAURI__ && !window.__TAURI_INTERNALS__ && !window.ipc) throw 0 })
      await tryIt('ipc', () => fetch('http://ipc.localhost/window_content', { method: 'POST' }))
      await tryIt('image', () => new Promise((ok, no) => { const i = new Image(); i.onload = ok; i.onerror = no; i.src = 'https://example.com/favicon.ico' }))
      await tryIt('popup', () => { if (!window.open('https://example.com/')) throw 0 })
      setLog(out)
    })()
  }, [])
  return <pre id="log">{log.join('\\n')}</pre>
}
`
