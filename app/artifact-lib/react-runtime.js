// The React side of Dan's artifacts, bundled into one file (lib/react-runtime.js).
// An artifact's code may import only these modules; frame.js turns its JSX and
// imports into plain JavaScript with sucrase and hands it these objects.
import * as React from 'react'
import * as ReactDOM from 'react-dom'
import * as ReactDOMClient from 'react-dom/client'
import * as Recharts from 'recharts'
import * as Lucide from 'lucide-react'
import lodash from 'lodash'
import { transform } from 'sucrase'

const modules = {
  react: React,
  'react-dom': ReactDOM,
  'react-dom/client': ReactDOMClient,
  recharts: Recharts,
  'lucide-react': Lucide,
  lodash,
}

window.ArtifactRuntime = Object.freeze({
  modules,
  /** JSX, TypeScript and ES imports to CommonJS-style code for frame.js to run. */
  compile(code) {
    return transform(code, { transforms: ['jsx', 'typescript', 'imports'], production: true, jsxRuntime: 'classic' }).code
  },
})
