import { isVerificationFailure, redactUrl } from '@4cloudguru/pipeline-task-core';

/**
 * An error with the causes behind it. Node's fetch rejects with "fetch failed" and keeps
 * the reason (DNS, TLS, proxy, reset) in `cause`, sometimes as an AggregateError whose own
 * message is empty (#580).
 */
export function describeError(error: unknown): string {
    const parts: string[] = [];
    let current: unknown = error;
    for (let depth = 0; current !== undefined && current !== null && depth < 4; depth++) {
        const { message, code, errors, cause } = (current instanceof Error ? current : { message: String(current) }) as
            { message: string; code?: unknown; errors?: unknown[]; cause?: unknown };
        const text = message || (errors ?? []).map(e => (e instanceof Error ? e.message : String(e))).join('; ');
        const withCode = typeof code === 'string' && !text.includes(code) ? `${text} (${code})`.trim() : text;
        if (withCode && !parts.some(p => p.includes(withCode))) parts.push(withCode);
        current = cause;
    }
    return parts.join(': ');
}

/**
 * A rejection handler for a request, `await fetchText(url).catch(fetchFailure(url))`: names
 * the URL, without credentials, and the cause. A VerificationFailure passes through
 * unchanged, because callers act on its type.
 */
export function fetchFailure(url: string): (error: unknown) => never {
    return (error) => {
        if (isVerificationFailure(error)) throw error;
        const shown = redactUrl(url);
        const reason = describeError(error);
        throw new Error(reason.includes(shown) ? reason : `Could not fetch ${shown}: ${reason}`);
    };
}
