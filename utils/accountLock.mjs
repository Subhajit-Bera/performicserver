/**
 * Serializes everything that can create or change the sign-in details of one
 * email address: code verification, password reset and Google sign-in.
 */
export const lockAccount = (client, email) =>
    client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`account:${email}`]);
