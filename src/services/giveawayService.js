
import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { sendGiveawayWinnerCodes } from '../utils/giveawayClaims.js';
import { logger } from '../utils/logger.js';
import { TitanBotError, ErrorTypes } from '../utils/errorHandler.js';
import { getColor, botConfig } from '../config/bot.js';
import { getEndedGiveaways, markGiveawayEnded } from '../utils/database.js';
import { checkRateLimit, getRateLimitStatus } from '../utils/rateLimiter.js';
import { logEvent, EVENT_TYPES } from './loggingService.js';

const GIVEAWAY_CONFIG = botConfig.giveaways || {};
const GIVEAWAY_INTERACTION_COOLDOWN = 1000;

function getGiveawayInteractionKey(userId, giveawayId) {
    return `giveaway:${userId}:${giveawayId}`;
}

export function parseDuration(durationString) {
    if (!durationString || typeof durationString !== 'string') {
        throw new TitanBotError(
            'Invalid duration format',
            ErrorTypes.VALIDATION,
            'Use a valid duration, e.g. 1h, 30m, 5d or 10s.'
        );
    }

    const match = durationString.trim().match(/^(\d+)([hmds])$/i);

    if (!match) {
        throw new TitanBotError(
            `Invalid duration: ${durationString}`,
            ErrorTypes.VALIDATION,
            'Use 1h, 30m, 5d or 10s.'
        );
    }

    const amount = Number.parseInt(match[1], 10);
    const unit = match[2].toLowerCase();

    if (amount <= 0 || amount > 999) {
        throw new TitanBotError(
            'Duration out of range',
            ErrorTypes.VALIDATION,
            'Duration must be between 1 and 999 units.'
        );
    }

    const multipliers = {
        s: 1000,
        m: 60 * 1000,
        h: 60 * 60 * 1000,
        d: 24 * 60 * 60 * 1000
    };

    const ms = amount * multipliers[unit];
    const maxDuration = GIVEAWAY_CONFIG.maximumDuration ?? 30 * 24 * 60 * 60 * 1000;
    const minDuration = GIVEAWAY_CONFIG.minimumDuration ?? 10 * 1000;

    if (ms < minDuration || ms > maxDuration) {
        throw new TitanBotError(
            'Duration outside allowed range',
            ErrorTypes.VALIDATION,
            `Duration must be between ${Math.ceil(minDuration / 1000)} seconds and ${Math.floor(maxDuration / 86400000)} days.`
        );
    }

    return ms;
}

export function validatePrize(prize) {
    if (typeof prize !== 'string' || !prize.trim() || prize.trim().length > 256) {
        throw new TitanBotError(
            'Invalid giveaway prize',
            ErrorTypes.VALIDATION,
            'Prize must be between 1 and 256 characters.'
        );
    }

    return prize.trim();
}

export function validateWinnerCount(winnerCount) {
    const minimum = GIVEAWAY_CONFIG.minimumWinners ?? 1;
    const maximum = GIVEAWAY_CONFIG.maximumWinners ?? 10;

    if (!Number.isInteger(winnerCount) || winnerCount < minimum || winnerCount > maximum) {
        throw new TitanBotError(
            'Invalid winner count',
            ErrorTypes.VALIDATION,
            `Winner count must be between ${minimum} and ${maximum}.`
        );
    }
}

export function createGiveawayEmbed(giveaway, status, winners = []) {
    const ended = status === 'ended' || status === 'reroll';
    const emoji = status === 'reroll' ? '🔄' : '🎉';

    const embed = new EmbedBuilder()
        .setTitle(`${emoji} ${giveaway.prize || 'Giveaway'}`)
        .setDescription(
            ended
                ? 'This giveaway has ended!'
                : 'React with the button below to enter!'
        )
        .setColor(getColor(ended ? 'giveaway.ended' : 'giveaway.active'))
        .addFields(
            {
                name: '👤 Hosted by',
                value: giveaway.hostId ? `<@${giveaway.hostId}>` : 'Unknown',
                inline: true
            },
            {
                name: '🏆 Winners',
                value: String(giveaway.winnerCount || 1),
                inline: true
            },
            {
                name: '👥 Entries',
                value: String(giveaway.participants?.length || 0),
                inline: true
            }
        )
        .setTimestamp();

    if (ended) {
        embed.addFields({
            name: '🎯 Winners',
            value: winners.length
                ? winners.map(id => `<@${id}>`).join(', ')
                : 'No valid entries',
            inline: false
        });
    } else {
        const endTime = giveaway.endsAt || giveaway.endTime;
        if (endTime) {
            embed.addFields({
                name: '⏰ Ends',
                value: `<t:${Math.floor(Number(endTime) / 1000)}:R>`,
                inline: false
            });
        }
    }

    return embed;
}

export function createGiveawayButtons(ended = false) {
    const row = new ActionRowBuilder();

    if (ended) {
        row.addComponents(
            new ButtonBuilder()
                .setCustomId('giveaway_reroll')
                .setLabel('🎲 Reroll')
                .setStyle(ButtonStyle.Secondary),
            new ButtonBuilder()
                .setCustomId('giveaway_view')
                .setLabel('👁️ View Winners')
                .setStyle(ButtonStyle.Primary)
        );
    } else {
        row.addComponents(
            new ButtonBuilder()
                .setCustomId('giveaway_join')
                .setLabel('🎉 Join')
                .setStyle(ButtonStyle.Primary),
            new ButtonBuilder()
                .setCustomId('giveaway_end')
                .setLabel('🛑 End')
                .setStyle(ButtonStyle.Danger)
        );
    }

    return row;
}

export function selectWinners(participants, winnerCount) {
    if (!Array.isArray(participants) || participants.length === 0) {
        return [];
    }

    if (!Number.isInteger(winnerCount) || winnerCount < 1) {
        throw new TitanBotError(
            'Invalid winner count',
            ErrorTypes.VALIDATION,
            'Winner count must be at least 1.'
        );
    }

    const shuffled = [...new Set(participants)];

    for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }

    return shuffled.slice(0, Math.min(winnerCount, shuffled.length));
}

export function isUserRateLimited(userId, giveawayId) {
    const status = getRateLimitStatus(
        getGiveawayInteractionKey(userId, giveawayId),
        GIVEAWAY_INTERACTION_COOLDOWN
    );

    return status.attempts >= 1 && status.remaining > 0;
}

export async function recordUserInteraction(userId, giveawayId) {
    await checkRateLimit(
        getGiveawayInteractionKey(userId, giveawayId),
        1,
        GIVEAWAY_INTERACTION_COOLDOWN
    );
}

export async function endGiveaway(client, giveaway, guildId, endedBy) {
    if (!giveaway) {
        throw new TitanBotError(
            'Giveaway does not exist',
            ErrorTypes.VALIDATION,
            'Cannot end a giveaway that does not exist.'
        );
    }

    if (giveaway.ended || giveaway.isEnded) {
        throw new TitanBotError(
            'Giveaway already ended',
            ErrorTypes.VALIDATION,
            'This giveaway has already ended.'
        );
    }

    const participants = Array.isArray(giveaway.participants)
        ? giveaway.participants
        : [];

    const winners = selectWinners(
        participants,
        giveaway.winnerCount || 1
    );

    const updatedGiveaway = {
        ...giveaway,
        guildId,
        ended: true,
        isEnded: true,
        winnerIds: winners,
        endedAt: new Date().toISOString(),
        endedBy,
        participantCount: participants.length
    };

    return {
        giveaway: updatedGiveaway,
        winners,
        participantCount: participants.length
    };
}

export async function checkGiveaways(client) {
    try {
        if (!client.db) {
            logger.warn('Database not available for giveaway check');
            return;
        }

        const endedGiveaways = await getEndedGiveaways(client);

        if (!endedGiveaways?.length) return;

        logger.info(`Processing ${endedGiveaways.length} ended giveaways`);

        for (const record of endedGiveaways) {
            try {
                const {
                    id: giveawayId,
                    guild_id: guildId,
                    message_id: messageId,
                    data: giveawayData
                } = record;

                const giveaway = typeof giveawayData === 'string'
                    ? JSON.parse(giveawayData)
                    : giveawayData;

                if (!giveaway || giveaway.ended || giveaway.isEnded) continue;

                const guild = client.guilds.cache.get(guildId);
                if (!guild) continue;

                const channel = await guild.channels
                    .fetch(giveaway.channelId)
                    .catch(() => null);

                if (!channel) continue;

                const message = await channel.messages
                    .fetch(messageId)
                    .catch(() => null);

                if (!message) continue;

                const participants = Array.isArray(giveaway.participants)
                    ? giveaway.participants
                    : [];

                const winners = selectWinners(
                    participants,
                    giveaway.winnerCount || 1
                );

                giveaway.guildId = guildId;
                giveaway.messageId = messageId;
                giveaway.ended = true;
                giveaway.isEnded = true;
                giveaway.winnerIds = winners;
                giveaway.endedAt = new Date().toISOString();

                const saved = await markGiveawayEnded(
                    client,
                    giveawayId,
                    giveaway
                );

                if (!saved) {
                    logger.error(`Could not save ended giveaway ${messageId}`);
                    continue;
                }

                let claimResults = [];

                if (winners.length > 0) {
                    claimResults = await sendGiveawayWinnerCodes(
                        client,
                        guildId,
                        giveaway,
                        winners
                    );

                    logger.info(
                        `Automatic giveaway claim results: ${claimResults.join(' | ')}`
                    );
                }

                await message.edit({
                    content: '🎉 **GIVEAWAY ENDED** 🎉',
                    embeds: [createGiveawayEmbed(giveaway, 'ended', winners)],
                    components: [createGiveawayButtons(true)]
                });

                if (winners.length > 0) {
                    const announcement =
                        `🎉 Congratulations ${winners.map(id => `<@${id}>`).join(', ')}! You won **${giveaway.prize || 'the giveaway'}**! Check your DMs for your claim code.`;

                    const pingMessage = await channel.send({
                        content: announcement
                    });

                    giveaway.winnerPingMessageId = pingMessage.id;

                    await markGiveawayEnded(
                        client,
                        giveawayId,
                        giveaway
                    );

                    try {
                        await logEvent({
                            client,
                            guildId,
                            eventType: EVENT_TYPES.GIVEAWAY_WINNER,
                            data: {
                                description: `Giveaway ended with ${winners.length} winner(s)`,
                                channelId: channel.id,
                                fields: [
                                    {
                                        name: '🎁 Prize',
                                        value: giveaway.prize || 'Mystery Prize!',
                                        inline: true
                                    },
                                    {
                                        name: '🏆 Winners',
                                        value: winners.map(id => `<@${id}>`).join(', '),
                                        inline: false
                                    },
                                    {
                                        name: '👥 Entries',
                                        value: String(participants.length),
                                        inline: true
                                    },
                                    ...(claimResults.length ? [{
                                        name: '📩 Claim Code DMs',
                                        value: claimResults
                                            .map(result => `• ${result}`)
                                            .join('\n')
                                            .slice(0, 1024),
                                        inline: false
                                    }] : [])
                                ]
                            }
                        });
                    } catch (error) {
                        logger.debug('Error logging giveaway winner:', error);
                    }
                } else {
                    await channel.send({
                        content: `The giveaway for **${giveaway.prize || 'Mystery Prize!'}** ended with no valid entries.`
                    });
                }

                logger.info(`Ended giveaway ${messageId} in guild ${guildId}`);
            } catch (error) {
                logger.error('Error processing giveaway:', error);
            }
        }
    } catch (error) {
        logger.error('Error checking giveaways:', error);
    }
}
