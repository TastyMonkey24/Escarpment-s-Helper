
import { randomBytes } from 'node:crypto';
import { saveGiveaway } from './giveaways.js';
import { logger } from './logger.js';

export async function sendGiveawayWinnerCodes(client, guildId, giveaway, winners) {
    giveaway.claimCodes ??= {};

    const results = [];

    for (const winnerId of winners) {
        try {
            // Reuse an existing valid code instead of generating duplicates.
            let claim = giveaway.claimCodes[winnerId];

            if (!claim || claim.invalidated || claim.claimed) {
                const code = `ESC-${randomBytes(4).toString('hex').toUpperCase()}`;

                claim = {
                    code,
                    claimed: false,
                    invalidated: false,
                    createdAt: new Date().toISOString()
                };

                giveaway.claimCodes[winnerId] = claim;
            }

            const user = await client.users.fetch(winnerId);

            await user.send({
                embeds: [{
                    color: 0x5865F2,
                    title: '🎉 Congratulations! You Won!',
                    description: `You won a giveaway in **${client.guilds.cache.get(guildId)?.name ?? 'our Discord server'}**!`,
                    fields: [
                        {
                            name: '🎁 Prize',
                            value: giveaway.prize || 'Mystery Prize!'
                        },
                        {
                            name: '🔐 Your Claim Code',
                            value: `\`\`\`${claim.code}\`\`\``
                        },
                        {
                            name: '📩 How to Claim',
                            value:
                                '1. Open our Discord server.\n' +
                                '2. Open a ticket.\n' +
                                '3. Send your claim code to staff.\n' +
                                '4. Wait for staff to verify your win.'
                        }
                    ],
                    footer: {
                        text: 'Keep your claim code private!'
                    },
                    timestamp: new Date().toISOString()
                }]
            });

            results.push(`${winnerId}: DM sent`);
            logger.info(`Giveaway claim DM sent to ${winnerId}`);
        } catch (error) {
            results.push(`${winnerId}: DM failed (${error.code ?? error.message})`);
            logger.error(`Giveaway DM failed for ${winnerId}: ${error.message}`);
        }
    }

    await saveGiveaway(client, guildId, giveaway);

    return results;
}
