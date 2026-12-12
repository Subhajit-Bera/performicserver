/**
 * Auto-links a pending external agent referral (agent_referrals) when that
 * referred student later creates an account with the same email address.
 */
export async function linkExternalReferralOnSignup(client, normalizedEmail, userRow, userColumns) {
    if (!userRow || userRow.referred_by) return userRow;

    const extRef = await client.query(
        `SELECT id, agent_id, referral_status, phone_number, stream, address
         FROM agent_referrals
         WHERE lower(email) = $1 AND linked_user_id IS NULL
         FOR UPDATE`,
        [normalizedEmail]
    );

    const ref = extRef.rows[0];
    if (!ref) return userRow;

    const linked = await client.query(
        `UPDATE users
         SET referred_by = $1,
             referral_status = $2,
             phone_number = COALESCE(NULLIF(phone_number, ''), $3),
             choice_of_stream = COALESCE(NULLIF(choice_of_stream, ''), $4),
             state_hometown = COALESCE(NULLIF(state_hometown, ''), $5)
         WHERE id = $6
         RETURNING ${userColumns}`,
        [ref.agent_id, ref.referral_status, ref.phone_number, ref.stream, ref.address, userRow.id]
    );

    await client.query('UPDATE agent_referrals SET linked_user_id = $1 WHERE id = $2', [
        userRow.id,
        ref.id,
    ]);

    return linked.rows[0];
}
