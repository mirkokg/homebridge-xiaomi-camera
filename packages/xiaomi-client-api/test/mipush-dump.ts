// Prints the encoder outputs for the fixed test inputs, to compare against the
// real push SDK:  node test/mipush-dump.ts
import * as m from '../push/mipush/codec.ts'
import * as f from './mipush-fixtures.ts'

const hex = (b: Buffer) => b.toString('hex')

console.log('CONN_CONFIG=' + hex(m.encodeConnConfig(f.UUID, 30, 0)))
console.log('CONN_KEY=' + hex(m.deriveConnKey(f.CHALLENGE, f.UUID)))

const sig = m.bindSig(
  'XMPUSH-PASS',
  {
    challenge: f.CHALLENGE,
    token: f.TOKEN,
    chid: '5',
    from: f.USERID + '@xiaomi.com/' + f.RESOURCE,
    id: f.BINDID,
    to: 'xiaomi.com',
    kick: '0',
    client_attrs: f.CLIENT_ATTRS,
    cloud_attrs: f.CLOUD_ATTRS,
  },
  f.SSECURITY,
)
console.log('BIND_SIG=' + sig)
console.log(
  'BIND_HEADER=' +
    hex(
      m.encodeBindHeader({
        token: f.TOKEN,
        kick: '0',
        method: 'XMPUSH-PASS',
        clientAttrs: f.CLIENT_ATTRS,
        cloudAttrs: f.CLOUD_ATTRS,
        sig,
      }),
    ),
)

const registration = m.encodeRegistration(f.REGISTRATION)
console.log('DE_REGINFO=' + hex(registration))

const container = m.encodeContainer(1, registration, f.APP_ID, f.PKG, f.USERID, f.RESOURCE)
console.log('DA_CONTAINER=' + hex(container))

const secKey = m.secmsgKey(f.SSECURITY, f.SECID)
console.log('SEC_KEY=' + hex(secKey))
console.log('SEC_PAYLOAD=' + hex(m.rc4(secKey, container)))
