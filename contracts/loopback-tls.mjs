import { execFileSync } from 'node:child_process';
import { isIP } from 'node:net';
import { join } from 'node:path';

/** Issues a one-day fixture CA and a separate server certificate without modifying system trust. */
export function loopbackCertificates(directory, host, name) {
	const key = join(directory, 'provider.key');
	const ca = join(directory, 'provider-ca.pem');
	const caKey = join(directory, 'ca.key');
	const request = join(directory, 'leaf.csr');
	const leaf = join(directory, 'leaf.pem');
	const openssl = { stdio: 'pipe', timeout: 15_000 };
	const subject = isIP(host) ? `IP:${host}` : `DNS:${host}`;
	execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
		'-subj', `/CN=${name}`, '-addext', 'basicConstraints=critical,CA:TRUE',
		'-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', caKey, '-out', ca], openssl);
	execFileSync('openssl', ['req', '-new', '-newkey', 'rsa:2048', '-nodes',
		'-subj', `/CN=${host}`, '-addext', `subjectAltName=${subject}`,
		'-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'extendedKeyUsage=serverAuth',
		'-keyout', key, '-out', request], openssl);
	execFileSync('openssl', ['x509', '-req', '-in', request, '-CA', ca, '-CAkey', caKey, '-CAcreateserial',
		'-copy_extensions', 'copy', '-days', '1', '-out', leaf], openssl);
	return { key, leaf, ca };
}
