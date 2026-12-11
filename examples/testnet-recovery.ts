// Protects a new testnet account, loses its key, and recovers it through a
// friend's account, end to end against the real testnet deployment.
//
//   npm run build
//   node examples/testnet-recovery.ts        (Node 23.6+; on Node 22, add --experimental-strip-types)

import { Keypair } from '@stellar/stellar-sdk';
import { keypairSigner, StellarKeyRecovery } from 'stellar-key-recovery-sdk';

async function fund(address: string): Promise<void> {
  const response = await fetch(`https://friendbot.stellar.org/?addr=${address}`);
  if (!response.ok) throw new Error(`friendbot answered ${response.status}`);
}

const skr = new StellarKeyRecovery({
  network: 'testnet',
  onEvent: (event) => {
    if (event.type === 'response') console.log(`  ${event.method} ${event.url} → ${event.status}`);
  },
});

const owner = Keypair.random();
const friend = Keypair.random();
console.log(`Funding the account ${owner.publicKey()} and its friend ${friend.publicKey()}`);
await Promise.all([fund(owner.publicKey()), fund(friend.publicKey())]);

console.log('\nSetting up recovery');
const setup = skr.setup({ account: owner.publicKey(), signer: keypairSigner(owner, 'testnet') });
const registration = await setup.register({
  identities: [
    { role: 'friend', authMethods: [{ type: 'stellar_address', value: friend.publicKey() }] },
  ],
});
const { submitted, analysis } = await setup.addServerSigner();
console.log(
  `Registered; the server's key ${registration.signers[0]?.key} is a signer (${submitted?.hash})`,
);
console.log(`The server can recover the account on its own: ${analysis.singleServerCanRecover}`);

console.log('\nThe owner loses their key. On a new device, the friend logs in to recover it');
const device = new StellarKeyRecovery({ network: 'testnet' });
const recovery = device.recovery();
await recovery.loginWithSep10({ account: friend.publicKey(), signer: friend });
const [found] = await recovery.findAccounts();
console.log(`The friend can recover ${found?.account.address}`);

const newKey = Keypair.random();
const result = await recovery.recover({
  account: owner.publicKey(),
  newSigner: newKey.publicKey(),
  removeSigners: [owner.publicKey()],
});
console.log(`Recovery ${result.status} in ledger ${result.ledger}: ${result.hash}`);

await device.auth.loginWithSep10({ account: owner.publicKey(), signer: newKey });
console.log(`The new key ${newKey.publicKey()} controls the account.`);

const { submitted: removed } = await device
  .setup({ account: owner.publicKey(), signer: newKey })
  .unregister();
console.log(
  `Turned recovery off: removed the server's key (${removed?.hash}) and deleted the registration.`,
);
