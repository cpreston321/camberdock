import { test, expect } from 'bun:test'
import { buildStatus } from '../server/public/status'

test('maintenance overrides a failed probe without exposing the window', () => {
  const config = { enabled: true, title:'Status', entries:[{uuid:'a',label:'API'}] }
  const result = buildStatus(config, [{uuid:'a',maintenance:true,health:{checkedAt:1,ok:false}}])
  expect(result.components).toEqual([{name:'API',state:'maintenance',uptime:null}])
})
