// Compares the embedded HashiCorp GPG public key (src/hashicorp-gpg-key.ts,
// compiled to src/hashicorp-gpg-key.js) against the key HashiCorp currently
// publishes. Run weekly (see .github/workflows/weekly-security.yml) rather
// than per-PR: it depends on an external network fetch and only needs to
// catch a key rotation, not gate every change.
//
// Run `npm run compile` before this script so src/hashicorp-gpg-key.js exists.
// Named .cjs (not .js) so it is tracked by git — the repo's .gitignore excludes
// Tasks/**/*.js build output, which would otherwise drop this file.
const openpgp = require('openpgp');
const { HASHICORP_GPG_PUBLIC_KEY } = require('../src/hashicorp-gpg-key');

const PUBLISHED_KEY_URL = 'https://www.hashicorp.com/.well-known/pgp-key.txt';

// A fingerprint match proves the embedded key is the one HashiCorp publishes.
// It does NOT prove the key is still usable: an expired key keeps its
// fingerprint, so the two keys stay equal right through the expiry and this
// gate stayed green while every install broke (#338).
//
// The break is fail-closed -- openpgp rejects a signature from an expired key,
// so verifySha256/verifyDetached raise a VerificationFailure and the install
// aborts rather than trusting unverified material. The cost is therefore an
// abrupt outage with a misleading message ("signature verification failed"
// reads like tampering, not like an expired trust root), which is exactly the
// kind of thing worth knowing about months ahead instead of on the morning it
// happens.
//
// FAIL_DAYS is deliberately short enough that the red window is bounded and
// acting on it clears it; WARN_DAYS is long enough to be noticed during
// ordinary work. Rotating the embedded key is the remedy for both.
const EXPIRY_FAIL_DAYS = 90;
const EXPIRY_WARN_DAYS = 365;
const MS_PER_DAY = 86400000;

/**
 * Pure expiry decision, separated from the fetch so it can be tested against
 * synthetic dates -- the real key expires in 2030, so a test driven by the
 * actual key could not exercise the branches that matter.
 *
 * @param {Date|number} expirationTime openpgp's getExpirationTime(): a Date, or Infinity for a key that never expires.
 * @param {number} now epoch millis.
 */
function classifyExpiry(expirationTime, now) {
    if (expirationTime === Infinity) {
        return { verdict: 'ok', daysLeft: Infinity, message: 'Embedded key does not expire.' };
    }
    const expiresAt = expirationTime instanceof Date ? expirationTime.getTime() : Number(expirationTime);
    if (!Number.isFinite(expiresAt)) {
        // An unreadable expiry is not evidence of validity. Fail rather than
        // treat "we could not tell" as "it is fine".
        return { verdict: 'fail', daysLeft: NaN, message: 'Could not determine the embedded key\'s expiration time.' };
    }
    const daysLeft = Math.floor((expiresAt - now) / MS_PER_DAY);
    const on = new Date(expiresAt).toISOString().slice(0, 10);
    if (daysLeft < 0) {
        return { verdict: 'fail', daysLeft, message: `Embedded HashiCorp GPG key EXPIRED on ${on}. Signature verification is failing for every install; rotate HASHICORP_GPG_PUBLIC_KEY now.` };
    }
    if (daysLeft <= EXPIRY_FAIL_DAYS) {
        return { verdict: 'fail', daysLeft, message: `Embedded HashiCorp GPG key expires on ${on} (${daysLeft} day(s) away). Rotate HASHICORP_GPG_PUBLIC_KEY before it lapses -- once it does, every verified install fails closed.` };
    }
    if (daysLeft <= EXPIRY_WARN_DAYS) {
        return { verdict: 'warn', daysLeft, message: `Embedded HashiCorp GPG key expires on ${on} (${daysLeft} day(s) away). Plan the rotation.` };
    }
    return { verdict: 'ok', daysLeft, message: `Embedded key valid until ${on} (${daysLeft} day(s) away).` };
}

const SIGN_DATA = 2; // the "may sign data" key flag, RFC 9580 section 5.2.3.29

const newestFirst = (signatures) => [...signatures].sort((a, b) => b.created - a.created);
const canSign = (subkey) => subkey.bindingSignatures.some((s) => s.keyFlags && (s.keyFlags[0] & SIGN_DATA));
const madeAt = (signature) => signature.created.toISOString().slice(0, 10);
/** Signatures in `published` that `embedded` does not carry, compared by when they were made. */
const missingFrom = (embedded, published) =>
    newestFirst(published).filter((p) => !embedded.some((e) => e.created.getTime() === p.created.getTime()));

/**
 * What HashiCorp has published that the embedded key does not know about.
 *
 * The primary fingerprint alone cannot answer that: it stays the same when the key is
 * re-certified, gets a new signing subkey or is revoked, and HashiCorp signs with a
 * subkey (#579). A revocation the embedded key already carries is not reported, because
 * OpenPGP.js then refuses the signatures itself.
 *
 * @returns {string[]} one message per problem; empty when the embedded key is current.
 */
function findKeyProblems(embeddedKey, publishedKey) {
    if (embeddedKey.getFingerprint() !== publishedKey.getFingerprint()) {
        return ['the published key has a different primary fingerprint'];
    }
    const problems = [];
    if (missingFrom(embeddedKey.revocationSignatures, publishedKey.revocationSignatures).length > 0) {
        problems.push('the published primary key is REVOKED; the embedded copy still trusts it');
    }
    const certifications = (key) => key.users.flatMap((user) => user.selfCertifications);
    for (const s of missingFrom(certifications(embeddedKey), certifications(publishedKey))) {
        problems.push(`the published key was re-certified on ${madeAt(s)}; the embedded copy lacks that certification`);
    }
    for (const subkey of publishedKey.subkeys.filter(canSign)) {
        const id = subkey.getFingerprint();
        const known = embeddedKey.subkeys.find((s) => s.getFingerprint() === id);
        if (!known) {
            if (subkey.revocationSignatures.length === 0) problems.push(`the published signing subkey ${id} is not embedded`);
            continue;
        }
        if (missingFrom(known.revocationSignatures, subkey.revocationSignatures).length > 0) {
            problems.push(`the published signing subkey ${id} is REVOKED; the embedded copy still trusts it`);
        }
        for (const s of missingFrom(known.bindingSignatures, subkey.bindingSignatures)) {
            problems.push(`the signing subkey ${id} was re-bound on ${madeAt(s)}; the embedded copy lacks that binding`);
        }
    }
    return problems;
}

/**
 * The soonest expiry that would break verification: the primary key's or that of the
 * subkey that signs. A key with no usable signing key left gives NaN, which
 * classifyExpiry() treats as a failure.
 */
async function getEffectiveExpiry(key, date = new Date()) {
    let signingKey;
    try {
        signingKey = await key.getSigningKey(undefined, date);
    } catch {
        return NaN;
    }
    const times = [await key.getExpirationTime(), await signingKey.getExpirationTime()]
        .map((t) => (t === null || t === undefined ? NaN : Number(t)));
    const soonest = Math.min(...times);
    return soonest === Infinity ? Infinity : new Date(soonest);
}

async function main() {
    const response = await fetch(PUBLISHED_KEY_URL);
    if (!response.ok) {
        throw new Error(`Failed to fetch ${PUBLISHED_KEY_URL}: HTTP ${response.status}`);
    }
    const publishedArmoredKey = await response.text();

    const embeddedKey = await openpgp.readKey({ armoredKey: HASHICORP_GPG_PUBLIC_KEY });
    const publishedKey = await openpgp.readKey({ armoredKey: publishedArmoredKey });

    const embeddedFingerprint = embeddedKey.getFingerprint();
    const publishedFingerprint = publishedKey.getFingerprint();

    console.log(`Embedded key fingerprint:  ${embeddedFingerprint}`);
    console.log(`Published key fingerprint: ${publishedFingerprint}`);

    const problems = findKeyProblems(embeddedKey, publishedKey);
    if (problems.length > 0) {
        console.error(
            `\nThe key embedded in src/hashicorp-gpg-key.ts is behind the one HashiCorp publishes (${PUBLISHED_KEY_URL}):\n` +
            problems.map((p) => `  - ${p}`).join('\n') +
            `\nUpdate HASHICORP_GPG_PUBLIC_KEY as described in that file's header.`
        );
        process.exit(1);
    }

    console.log('\nEmbedded GPG key carries everything in the currently published HashiCorp key.');

    // Currency is two questions, not one: is this still the key HashiCorp
    // publishes (above), and is it still valid (below)?
    const expiry = classifyExpiry(await getEffectiveExpiry(embeddedKey), Date.now());
    if (expiry.verdict === 'fail') {
        console.error(`\n${expiry.message}`);
        process.exit(1);
    }
    if (expiry.verdict === 'warn') {
        // ::warning surfaces in the run summary, so a year's notice is visible
        // without a year of red.
        console.log(`::warning title=HashiCorp GPG key approaching expiry::${expiry.message}`);
    }
    console.log(expiry.message);
}

module.exports = { classifyExpiry, findKeyProblems, getEffectiveExpiry, EXPIRY_FAIL_DAYS, EXPIRY_WARN_DAYS };

// Only run when invoked directly, so requiring this file from a test does not
// perform a network fetch or call process.exit.
if (require.main === module) {
    main().catch((err) => {
        console.error(err);
        process.exit(1);
    });
}
