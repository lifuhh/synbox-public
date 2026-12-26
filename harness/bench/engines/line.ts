// A slow line between one page and the network: a proxy the page's browser goes through, with a set speed and round
// trip. DevTools' own throttling (and cdp-perf's, which uses it) slows each request inside the browser, after the
// server has answered: it leaves out the setting up of connections, and the order in which a server sends what one
// connection asked it for. On this line both count, as on a phone's, and in WebKit too, which has no throttling.

import net from 'node:net'

/** Where the line answers for the site under test. WebKit asks localhost past any proxy, so it has a name of its own */
export const SITE_HOST = 'site.bench.test'

export interface LineOptions {
  /** Download speed, megabits a second */
  mbps: number
  /** Milliseconds */
  roundTrip: number
  /** Hosts beside the site that answer; every other one is refused, and so is any request that writes */
  hosts: RegExp
}

export interface Line {
  /** For a browser context's `proxy.server` */
  server: string
  /** The site's own requests in order: path and query */
  asked: string[]
  close: () => void
}

const PIECE = 4096
// What waits on the line's far side before its senders are told to stop, as a router's buffer
const FULL = 65_536
const ROOM = 32_768

const HEAD_END = '\r\n\r\n'

/** The answer's head, told to end the connection: one request a connection keeps the line's bookkeeping simple */
const closing = (answer: Buffer): Buffer => {
  const status = answer.indexOf('\r\n') + 2
  const end = answer.indexOf(HEAD_END) + 2
  const rest = answer
    .subarray(status, end)
    .toString('latin1')
    .replaceAll(/^(?:connection|keep-alive):.*\r\n/gimu, '')
  return Buffer.concat([
    answer.subarray(0, status),
    Buffer.from(`connection: close\r\n${rest}`, 'latin1'),
    answer.subarray(end),
  ])
}

const targetOf = (method: string, target: string) => {
  if (method === 'CONNECT') {
    const [host = '', port = '443'] = target.split(':')
    return { host, path: null, port: Number(port) }
  }
  const url = new URL(target)
  return {
    host: url.hostname,
    path: `${url.pathname}${url.search}`,
    port: Number(url.port === '' ? 80 : url.port),
  }
}

export const slowLine = async ({
  mbps,
  roundTrip,
  hosts,
}: LineOptions): Promise<Line> => {
  const bytesPerMs = (mbps * 1024 * 1024) / 8 / 1000
  const oneWay = roundTrip / 2
  const asked: string[] = []
  const senders = new Set<net.Socket>()
  const sockets = new Set<net.Socket>()
  // When the line is free again, and what waits for it
  let free = 0
  let waiting = 0

  const sent = (bytes: number) => {
    waiting -= bytes
    if (waiting < ROOM) {
      for (const sender of senders) {
        sender.resume()
      }
    }
  }
  const down = (bytes: Buffer, client: net.Socket) => {
    for (let at = 0; at < bytes.length; at += PIECE) {
      const piece = bytes.subarray(at, at + PIECE)
      waiting += piece.length
      free = Math.max(free, performance.now()) + piece.length / bytesPerMs
      setTimeout(sent, free - performance.now(), piece.length)
      setTimeout(
        () => {
          if (!client.destroyed) {
            client.write(piece)
          }
        },
        free + oneWay - performance.now()
      )
    }
    if (waiting > FULL) {
      for (const sender of senders) {
        sender.pause()
      }
    }
  }

  const connect = (client: net.Socket, head: string, body: Buffer) => {
    const [method = '', target = ''] = head.split(' ')
    const { host, path, port } = targetOf(method, target)
    const site = host === SITE_HOST
    if (
      !(path === null || method === 'GET') ||
      !((site && path !== null) || hosts.test(host))
    ) {
      client.end(
        `HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close${HEAD_END}`
      )
      return
    }
    if (site && path !== null) {
      asked.push(path)
    }
    const server = net.connect(port, site ? '127.0.0.1' : host)
    server.setNoDelay(true)
    senders.add(server)
    sockets.add(server)
    const up = (bytes: Buffer) => {
      setTimeout(() => {
        if (!server.destroyed) {
          server.write(bytes)
        }
      }, oneWay)
    }
    let begun = path === null
    server.on('data', (bytes: Buffer) => {
      down(begun ? bytes : closing(bytes), client)
      begun = true
    })
    server.on('end', () => {
      setTimeout(
        () => {
          client.end()
        },
        Math.max(0, free - performance.now()) + oneWay + 5
      )
    })
    server.on('error', () => {
      client.destroy()
    })
    server.on('close', () => {
      senders.delete(server)
    })
    client.on('close', () => {
      server.destroy()
    })
    if (path === null) {
      // Setting up a connection takes a round trip; its TLS then takes its own, through the line
      setTimeout(() => {
        client.write(`HTTP/1.1 200 OK${HEAD_END}`)
      }, roundTrip)
      client.on('data', up)
      if (body.length > 0) {
        up(body)
      }
      return
    }
    const fields = head
      .split('\r\n')
      .slice(1)
      .filter((field) => !/^(?:proxy-)?connection:/iu.test(field))
    up(
      Buffer.from(
        `GET ${path} HTTP/1.1\r\n${fields.join('\r\n')}\r\nconnection: close${HEAD_END}`,
        'latin1'
      )
    )
  }

  const proxy = net.createServer((client) => {
    sockets.add(client)
    client.on('error', () => {
      client.destroy()
    })
    let begun = Buffer.alloc(0)
    const onHead = (bytes: Buffer) => {
      begun = Buffer.concat([begun, bytes])
      const end = begun.indexOf(HEAD_END)
      if (end === -1) {
        return
      }
      client.off('data', onHead)
      connect(
        client,
        begun.subarray(0, end).toString('latin1'),
        begun.subarray(end + HEAD_END.length)
      )
    }
    client.on('data', onHead)
  })
  // oxlint-disable-next-line promise/avoid-new -- settles when the server listens
  await new Promise<void>((resolve) => {
    proxy.listen(0, '127.0.0.1', resolve)
  })
  const address = proxy.address()
  if (address === null || typeof address === 'string') {
    throw new Error('the slow line has no port')
  }
  return {
    asked,
    close: () => {
      for (const socket of sockets) {
        socket.destroy()
      }
      proxy.close()
    },
    server: `http://127.0.0.1:${address.port}`,
  }
}
