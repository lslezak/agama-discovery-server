// Synthetic mDNS responses shaped like avahi-daemon's answers for the Agama
// service (agama.service, §2). To be replaced by packets captured from a real
// Agama live image in milestone M1.
import dnsPacket, { type Answer, type Packet } from "dns-packet";

export const QUERY = "_agama._sub._https._tcp.local";

export function serviceName(host: string): string {
  return `Agama Installer (https://${host})._https._tcp.local`;
}

export interface AgamaRecords {
  host: string;
  port?: number;
  ipv4?: string[];
  ipv6?: string[];
  ttl?: { ptr?: number; srv?: number; addr?: number };
}

export function ptr(host: string, ttl = 4500): Answer {
  return { name: QUERY, type: "PTR", ttl, data: serviceName(host) };
}

export function srv(host: string, port = 433, ttl = 120): Answer {
  return {
    name: serviceName(host),
    type: "SRV",
    ttl,
    flush: true,
    data: { port, target: host, priority: 0, weight: 0 },
  };
}

export function txt(host: string, entries: string[] = [], ttl = 4500): Answer {
  return { name: serviceName(host), type: "TXT", ttl, flush: true, data: entries.length ? entries : [Buffer.alloc(0)] };
}

export function a(host: string, address: string, ttl = 120, flush = true): Answer {
  return { name: host, type: "A", ttl, flush, data: address };
}

export function aaaa(host: string, address: string, ttl = 120, flush = true): Answer {
  return { name: host, type: "AAAA", ttl, flush, data: address };
}

/** Round-trips through the wire format, as a received packet would be. */
export function wire(packet: Partial<Packet>): Packet {
  return dnsPacket.decode(
    dnsPacket.encode({ type: "response", flags: dnsPacket.AUTHORITATIVE_ANSWER, ...packet } as Packet),
  );
}

/** Avahi's answer to the subtype query: PTR, with SRV, TXT and addresses as additional records. */
export function subtypeAnswer(r: AgamaRecords): Packet {
  return wire({
    answers: [ptr(r.host, r.ttl?.ptr)],
    additionals: [
      srv(r.host, r.port, r.ttl?.srv),
      txt(r.host),
      ...(r.ipv4 ?? []).map((ip) => a(r.host, ip, r.ttl?.addr)),
      ...(r.ipv6 ?? []).map((ip) => aaaa(r.host, ip, r.ttl?.addr)),
    ],
  });
}

/** Avahi's goodbye when a service is withdrawn: every record with TTL 0. */
export function goodbye(host: string): Packet {
  return wire({
    answers: [
      ptr(host, 0),
      { name: "_https._tcp.local", type: "PTR", ttl: 0, data: serviceName(host) },
      srv(host, 433, 0),
    ],
  });
}
