import * as http from 'http';
import * as net from 'net';

/**
 * A minimal HTTP CONNECT proxy for tests. It opens a TCP connection to the requested
 * host and port, passes the bytes both ways, and adds each requested target to `tunnels`,
 * so that a test can assert that the connection went through the proxy.
 */
export function connectProxy(tunnels: string[]): http.Server {
    const proxy = http.createServer((_req, res) => { res.writeHead(405); res.end(); });
    proxy.on('connect', (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
        tunnels.push(String(req.url));
        const [host, port] = String(req.url).split(':');
        const upstream = net.connect(Number(port), host, () => {
            client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            upstream.write(head);
            upstream.pipe(client);
            client.pipe(upstream);
        });
        upstream.on('error', () => client.destroy());
        client.on('error', () => upstream.destroy());
    });
    return proxy;
}
