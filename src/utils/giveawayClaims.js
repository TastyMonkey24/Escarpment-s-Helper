
import { randomBytes } from 'node:crypto';
import { unwrapReplitData } from './database.js';
import { logger } from './logger.js';

// Prevent two giveaway processes from DMing the same winner simultaneously.
const processingClaims = new Set();

async function persistGiveaway(client, guildId, giveaway) {
    if (!client.db) {
        throw new Error('Database is unavailable');
    }

    const key = `guild:${guildId}:giveaways`;
    const stored = unwrapReplitData(await client.db.get(key, {}));

    const giveawayMap = Array.isArray(stored)
        ? Object.fromEntries(
            stored
                .filter(item => item?.messageId)
                .map(item => [item.messageId, item])
        )
        : { ...(stored || {}) };

    giveawayMap[giveaway.messageId] = giveaway;

    await client.db.set(key, giveawayMap);
}

export async function sendGiveawayWinnerCodes(client, guildId, giveaway, winners) {
    if (!giveaway || !giveaway.messageId) {
        throw new Error('Invalid giveaway supplied to claim-code sender');
    }

    if (!Array.isArray(winners) || winners.length === 0) {
        return [];
    }

    giveaway.claimCodes ??= {};

    const results = [];

    for (const winnerId of [...new Set(winners)]) {
        const lockKey = `${guildId}:${giveaway.messageId}:${winnerId}`;

        if (processingClaims.has(lockKey)) {
            results.push(`${winnerId}: already processing`);
            continue;
        }

        processingClaims.add(lockKey);

        try {
            let claim = giveaway.claimCodes[winnerId];

            // Do not replace an existing code or send another DM.
            if (claim?.claimed || claim?.dmSent) {
                results.push(`${winnerId}: already processed`);
                continue;
            }

            // Generate a code only if this winner does not already have one.
            if (!claim || claim.invalidated) {
                claim = {
                    code: `ESC-${randomBytes(4).toString('hex').toUpperCase()}`,
                    claimed: false,
                    invalidated: false,
                    dmSent: false,
                    createdAt: new Date().toISOString()
                };

                giveaway.claimCodes[winnerId] = claim;
            }

            // Save the code before attempting to send the DM.
            await persistGiveaway(client, guildId, giveaway);

            const user = await client.users.fetch(winnerId);
            const guildName =
                client.guilds.cache.get(guildId)?.name ?? 'our Discord server';

            await user.send({
                embeds: [{
                    color: 0x5865F2,
                    title: '🎉 Congratulations! You Won!',
                    description: `You won a giveaway in **${guildName}**!`,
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

            claim.dmSent = true;
            claim.dmSentAt = new Date().toISOString();

            await persistGiveaway(client, guildId, giveaway);

            results.push(`${winnerId}: DM sent`);
            logger.info(`Giveaway claim DM sent to ${winnerId}`);
        } catch (error) {
            results.push(`${winnerId}: DM failed (${error.code ?? error.message})`);
            logger.error(
                `Giveaway claim DM failed for ${winnerId}: ${error.message}`
            );
        } finally {
            processingClaims.delete(lockKey);
        }
    }

    return results;
}
