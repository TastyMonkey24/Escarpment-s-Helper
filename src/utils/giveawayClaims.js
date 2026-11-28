
import { randomBytes } from 'node:crypto';
import { unwrapReplitData } from './database.js';
import { logger } from './logger.js';

const VERIFICATION_CHANNEL_ID = '1575843471191969883';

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

            if (claim?.claimed || claim?.dmSent) {
                results.push(`${winnerId}: already processed`);
                continue;
            }

            if (!claim || claim.invalidated) {
                claim = {
                    code: `ESC-${randomBytes(4).toString('hex').toUpperCase()}`,
                    claimed: false,
                    invalidated: false,
                    dmSent: false,
                    staffVerificationPosted: false,
                    createdAt: new Date().toISOString()
                };

                giveaway.claimCodes[winnerId] = claim;
            }

            // Save the claim code before sending anything.
            await persistGiveaway(client, guildId, giveaway);

            // Post the exact same code in the staff channel.
            if (!claim.staffVerificationPosted) {
                const verificationChannel = await client.channels
                    .fetch(VERIFICATION_CHANNEL_ID)
                    .catch(() => null);

                if (!verificationChannel?.isTextBased()) {
                    throw new Error('Staff verification channel unavailable.');
                }

                const staffMessage = await verificationChannel.send({
                    embeds: [{
                        color: 0x5865F2,
                        title: '🔐 Giveaway Winner Verification',
                        description: 'Compare this code with the code sent to the winner by the bot.',
                        fields: [
                            {
                                name: '🎁 Prize',
                                value: giveaway.prize || 'Mystery Prize!',
                                inline: true
                            },
                            {
                                name: '🏆 Winner',
                                value: `<@${winnerId}>`,
                                inline: true
                            },
                            {
                                name: '🔑 Verification Code',
                                value: `\`\`\`${claim.code}\`\`\``
                            },
                            {
                                name: '🆔 Giveaway Message ID',
                                value: giveaway.messageId
                            }
                        ],
                        footer: {
                            text: 'Escarpment Giveaway Verification'
                        },
                        timestamp: new Date().toISOString()
                    }]
                });

                claim.staffVerificationPosted = true;
                claim.staffVerificationMessageId = staffMessage.id;

                await persistGiveaway(client, guildId, giveaway);
            }

            // DM the winner using that exact saved code.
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
                                '4. Staff will compare it with the verification channel.'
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
            results.push(`${winnerId}: failed (${error.code ?? error.message})`);

            logger.error(
                `Giveaway claim processing failed for ${winnerId}: ${error.message}`
            );
        } finally {
            processingClaims.delete(lockKey);
        }
    }

    return results;
}
