const test = require('brittle')
const createTestnet = require('hyperdht/testnet')
const Hyperswarm = require('hyperswarm')
const NoiseWrap = require('hyperdht/lib/noise-wrap')
const Capability = require('hyperswarm-capability')
const Protomux = require('protomux')
const EventEmitter = require('bare-events')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const fs = require('bare-fs')
const os = require('bare-os')
const path = require('bare-path')
const { IPC, Link, attest, channels, protocol, room } = require('../index.js')
const { guardDialling } = require('../lib/peer-mux.js')

const raw = {
  preencode: (state, buffer) => (state.end += buffer.length),
  encode(state, buffer) {
    b4a.copy(buffer, state.buffer, state.start)
    state.start += buffer.length
  },
  decode() {}
}

const until = async (fn, ms = 20000) => {
  const stop = Date.now() + ms
  while (Date.now() < stop) {
    if (fn()) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return false
}

// A prop on a local DHT, and whoever `meet` makes for it to find.
async function prop(t, { secret = null } = {}) {
  const { bootstrap } = await createTestnet(3, { teardown: t.teardown })
  const mnemonic = attest.generateMnemonic()
  const identityKey = await attest.identityKeyOf(mnemonic)
  const roomKey = room.roomKey(secret)
  const dir = path.join(os.tmpdir(), 'link-test-' + b4a.toString(crypto.randomBytes(8), 'hex'))

  const ran = []
  const lines = []
  const ipc = new IPC({}, {})
  ipc.describe({ id: 'counter', version: '1.0.0', commands: [{ name: 'bump' }] })
  ipc.onCommand((name, args) => {
    ran.push(name)
    return args
  })
  const link = new Link(ipc, {
    identityKey,
    roomKey,
    storeDir: dir,
    bootstrap,
    log: (line) => lines.push(line)
  })
  t.teardown(async () => {
    await link.close()
    fs.rmSync(dir, { recursive: true })
  })

  const meet = async (onsocket, onswarm = () => {}) => {
    const swarm = new Hyperswarm({ bootstrap })
    t.teardown(() => swarm.destroy())
    onswarm(swarm)
    swarm.on('connection', (socket) => {
      socket.on('error', () => {})
      onsocket(socket)
    })
    await swarm.join(room.topic(identityKey, roomKey), { server: true, client: false }).flushed()
    return swarm
  }

  // An MCP: `create` is how it opens its channels, all at once as MCPs always have unless told.
  const mcp = async ({ create = channels.createChannels, first = () => {} } = {}) => {
    const heard = { described: [], results: [], channels: null }
    const swarm = await meet(async (socket) => {
      let gate = null
      let early = null
      const ch = create(socket, {
        onCapability: (m) => (gate ? gate.onCapability(m) : (early = m)),
        onDescribe: (m) => heard.described.push(m.appId),
        onCommandResult: (m) => heard.results.push(m)
      })
      first(ch)
      ch.sendAttestation({ proof })
      gate = room.guard(socket, ch, roomKey, {
        onVerified: () => {
          if (ch.openRest) ch.openRest()
          heard.channels = ch
        }
      })
      if (early) gate.onCapability(early)
    })
    const proof = await attest.attest(mnemonic, swarm.keyPair.publicKey)
    return heard
  }

  return { link, lines, ran, roomKey, meet, mcp }
}

for (const secret of [null, 'a shared phrase']) {
  const where = secret ? ' in a private room' : ''

  for (const create of [channels.createChannels, channels.createGatedChannels]) {
    test('an mcp attaches and commands, by ' + create.name + where, async function (t) {
      const p = await prop(t, { secret })
      const heard = await p.mcp({ create })
      p.link.open()
      t.ok(await until(() => heard.described.length), 'it hears what the prop is')
      heard.channels.sendCommand({ id: 7, name: 'bump', args: '"' + 'x'.repeat(100000) + '"' })
      t.ok(await until(() => heard.results.length), 'and it answers')
      t.is(heard.results[0].id, 7)
      t.is(JSON.parse(heard.results[0].result).length, 100000, 'however long')
    })
  }

  test('garbage costs a peer its connection, and the prop nothing' + where, async function (t) {
    const p = await prop(t, { secret })
    const meet = (send) => p.meet((socket) => send(Protomux.from(socket)))
    await meet((mux) => mux.stream.write(b4a.alloc(9, 255)))
    for (const protocol of ['subsystem/auth', 'subsystem/control']) {
      await meet((mux) => {
        const channel = mux.createChannel({ protocol })
        const types = [channel.addMessage({ encoding: raw }), channel.addMessage({ encoding: raw })]
        channel.open()
        for (const type of types) type.send(b4a.alloc(20, 255))
      })
    }
    p.link.open()
    t.ok(await until(() => p.lines.some((l) => l.startsWith('dropped'))), 'and it says so')
    const heard = await p.mcp()
    p.link.swarm.join(room.topic(p.link.identityKey, p.roomKey), { server: false }).refresh()
    t.ok(await until(() => heard.described.length), 'the mcp still gets through')
  })
}

test('nor does garbage while connecting', async function (t) {
  const p = await prop(t)
  let sent = 0
  await p.meet(
    () => {},
    (swarm) => {
      swarm.server.createHandshake = (keyPair, key) => {
        const handshake = new NoiseWrap(keyPair, key)
        handshake.send = () => {
          sent++
          return handshake.handshake.send(b4a.alloc(9, 255))
        }
        return handshake
      }
    }
  )
  const heard = await p.mcp()
  p.link.open()
  t.ok(await until(() => sent > 0))
  t.ok(await until(() => heard.described.length), 'the mcp still gets through')
})

test('what fails while dialling is the stream’s own error', async function (t) {
  const failing = () => {
    throw new TypeError('no')
  }
  const stream = new EventEmitter()
  Object.assign(stream, { connect: failing, changeRemote: failing })
  stream.destroy = (err) => stream.emit('error', err)
  const swarm = { dht: { connect: null, createRawStream: () => stream } }
  guardDialling(swarm, t.fail)

  const errors = []
  stream.on('error', (err) => errors.push(err.message))
  swarm.dht.createRawStream().connect()
  t.alike(errors, ['no'])
  await t.exception.all(stream.changeRemote(), /no/)
})

test('a command that comes before the proof waits, and never runs if none comes', async function (t) {
  const p = await prop(t)
  let sent = 0
  await p.meet((socket) => {
    const ch = channels.createChannels(socket)
    ch.sendCommand({ id: 1, name: 'stranger', args: '{}' })
    sent++
  })
  p.link.open()
  t.ok(await until(() => p.lines.some((l) => l.includes('never sent an attestation'))))
  t.ok(sent > 0)
  t.alike(p.ran, [])

  const early = (ch) => ch.sendCommand({ id: 1, name: 'early', args: '{}' })
  await p.mcp({ first: early })
  p.link.swarm.join(room.topic(p.link.identityKey, p.roomKey), { server: false }).refresh()
  t.ok(await until(() => p.ran.length), 'read once it does')
  t.alike(p.ran, ['early'])
})

test('an attestation is not looked at before the room secret has checked out', async function (t) {
  const p = await prop(t, { secret: 'a shared phrase' })
  const wrong = b4a.alloc(200, 1)
  let prove = false
  await p.meet((socket) => {
    const ch = channels.createChannels(socket)
    ch.sendAttestation({ proof: wrong })
    if (prove) ch.sendCapability({ proof: new Capability().generate(socket, p.roomKey) })
  })
  p.link.open()
  t.ok(await until(() => p.lines.some((l) => l.includes('never proved the room secret'))))
  t.absent(p.lines.some((l) => l.includes('not attested')))
  prove = true
  t.ok(await until(() => p.lines.some((l) => l.includes('not attested'))), 'and is, once it has')
})

test('a stranger may send little at once, and open few channels', async function (t) {
  const said = (p, what) => until(() => p.lines.some((l) => l.includes(what)))
  const cases = {
    'too much at once': (mux) => mux.stream.write(b4a.alloc(5000)),
    'too much': (mux) => {
      mux.stream.rawStream.write(b4a.from([255, 255, 255])) // 16 MB to come, it says
      setTimeout(() => mux.stream.rawStream.write(b4a.alloc(200000)), 100)
    },
    'too many channels': (mux) => {
      for (let i = 0; i < 40; i++) mux.createChannel({ protocol: 'other' + i }).open()
    },
    'subsystem/events twice': (mux) => {
      for (let i = 0; i < 3; i++) {
        mux.createChannel({ protocol: 'subsystem/events', unique: false }).open()
      }
    }
  }
  for (const [what, send] of Object.entries(cases)) {
    const p = await prop(t)
    await p.meet((socket) => send(Protomux.from(socket)))
    p.link.open()
    t.ok(await said(p, what), what)
  }
})
