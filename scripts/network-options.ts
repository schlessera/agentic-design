import { parseArgs } from 'node:util'
import { validateOrigin } from './network-auth.ts'

export function serverOptions(args:string[]) {
  const { values } = parseArgs({args, options:{
    port:{type:'string', default:'4545'}, origin:{type:'string'}, previews:{type:'string'},
    'auto-update':{type:'boolean', default:false},
  }})
  if (!/^\d{1,5}$/.test(values.port) || Number(values.port) > 65535) throw new Error('Invalid server port')
  const port = Number(values.port)
  const origin = values.origin === undefined ? undefined : validateOrigin(values.origin)
  if (origin && (!origin.startsWith('https://') || port === 0)) throw new Error('Use an HTTPS origin and a fixed loopback port')
  let previews:string|undefined
  if (values.previews !== undefined) {
    if (!origin || !values.previews.startsWith('https://*.')) throw new Error('Use --origin with --previews https://*.preview.example.com')
    const sample = new URL(validateOrigin(values.previews.replace('*.', 'sample.')))
    const suffix = sample.hostname.slice('sample.'.length)
    const control = new URL(origin).hostname
    if (!suffix.includes('.') || suffix.length > 220 || control === suffix || control.endsWith('.' + suffix) || suffix.endsWith('.' + control))
      throw new Error('Use a separate wildcard preview domain outside the server hostname')
    previews = sample.origin.replace('://sample.', '://*.')
  }
  return {port, origin, previews, autoUpdate:values['auto-update']}
}
