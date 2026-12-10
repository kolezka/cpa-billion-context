// A fresh test CA and two single-purpose identities, never reused by services.
import {execFileSync} from 'node:child_process';
import {X509Certificate} from 'node:crypto';
import {mkdir,readFile,rm,unlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export async function managementTLSFixture(home, port) {
  const cwd=join(home,'test-identities'); await mkdir(cwd,{mode:0o700});
  try {
    const openssl=(...args)=>execFileSync('openssl',args,{cwd,stdio:'pipe'});
    openssl('req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1','-subj','/CN=fixture-only CA','-addext','basicConstraints=critical,CA:TRUE','-keyout','ca.key','-out','ca.crt');
    for (const role of ['client','server']) {
      openssl('req','-new','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-subj','/CN=fixture-'+role,'-keyout',role+'.key','-out',role+'.csr');
      await writeFile(join(cwd,role+'.ext'),'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage='+role+'Auth\n'+(role==='server'?'subjectAltName=IP:127.0.0.1\n':''));
      openssl('x509','-req','-in',role+'.csr','-CA','ca.crt','-CAkey','ca.key','-set_serial',role==='client'?'2':'3','-days','1','-extfile',role+'.ext','-out',role+'.crt');
    }
    await unlink(join(cwd,'ca.key'));
    const shared={BILI_MC_PORT:String(port), BILI_MC_CA_FILE:join(cwd,'ca.crt')};
    const pin=new X509Certificate(await readFile(join(cwd,'client.crt'))).fingerprint256.replaceAll(':','').toLowerCase();
    return {certDir:cwd, plugin:{...shared,BILI_MC_CLIENT_CERT_FILE:join(cwd,'client.crt'),BILI_MC_CLIENT_KEY_FILE:join(cwd,'client.key')},sidecar:{...shared,BILI_MC_SERVER_CERT_FILE:join(cwd,'server.crt'),BILI_MC_SERVER_KEY_FILE:join(cwd,'server.key'),BILI_MC_CLIENT_SHA256:pin}};
  } catch (err) {
    await rm(cwd,{recursive:true,force:true});
    throw err;
  }
}
