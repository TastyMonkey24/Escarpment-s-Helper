
import { randomBytes } from 'node:crypto';
import {
    SlashCommandBuilder,
    PermissionFlagsBits,
    ChannelType,
    MessageFlags,
    EmbedBuilder
} from 'discord.js';

import { successEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';
import { TitanBotError, ErrorTypes } from '../../utils/errorHandler.js';
import { saveGiveaway } from '../../utils/giveaways.js';

import {
    parseDuration,
    validatePrize,
    validateWinnerCount,
    createGiveawayEmbed,
    createGiveawayButtons
} from '../../services/giveawayService.js';

import { logEvent, EVENT_TYPES } from '../../services/loggingService.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { botConfig } from '../../config/bot.js';

const GIVEAWAY_MIN_WINNERS = botConfig.giveaways?.minimumWinners ?? 1;
const GIVEAWAY_MAX_WINNERS = botConfig.giveaways?.maximumWinners ?? 10;

const VERIFICATION_CHANNEL_ID = '1575843471191969883';

function generateVerificationCode() {
    return `ESC-${randomBytes(4).toString('hex').toUpperCase()}`;
}

export default {
    data: new SlashCommandBuilder()
        .setName('gcreate')
        .setDescription('Starts a new giveaway in a specified channel.')
        .addStringOption(option =>
            option.setName('duration')
                .setDescription('How long the giveaway should last (e.g., 1h, 30m, 5d).')
                .setRequired(true)
        )
        .addIntegerOption(option =>
            option.setName('winners')
                .setDescription('The number of winners to pick.')
                .setMinValue(GIVEAWAY_MIN_WINNERS)
                .setMaxValue(GIVEAWAY_MAX_WINNERS)
                .setRequired(true)
        )
        .addStringOption(option =>
            option.setName('prize')
                .setDescription('The prize being given away.')
                .setRequired(true)
        )
        .addChannelOption(option =>
            option.setName('channel')
                .setDescription('The channel to send the giveaway to.')
                .addChannelTypes(ChannelType.GuildText)
                .setRequired(false)
        )
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

    async execute(interaction) {
        await InteractionHelper.safeDefer(interaction, {
            flags: MessageFlags.Ephemeral
        });

        if (!interaction.inGuild()) {
            throw new TitanBotError(
                'Giveaway command used outside guild',
                ErrorTypes.VALIDATION,
                'This command can only be used in a server.',
                { userId: interaction.user.id }
            );
        }

        if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
            throw new TitanBotError(
                'User lacks ManageGuild permission',
                ErrorTypes.PERMISSION,
                "You need the 'Manage Server' permission to start a giveaway.",
                { userId: interaction.user.id, guildId: interaction.guildId }
            );
        }

        const durationString = interaction.options.getString('duration');
        const winnerCount = interaction.options.getInteger('winners');
        const prize = interaction.options.getString('prize');
        const targetChannel = interaction.options.getChannel('channel') || interaction.channel;

        const durationMs = parseDuration(durationString);
        validateWinnerCount(winnerCount);
        const prizeName = validatePrize(prize);

        if (!targetChannel.isTextBased()) {
            throw new TitanBotError(
                'Target channel is not text-based',
                ErrorTypes.VALIDATION,
                'The channel must be a text channel.',
                { channelId: targetChannel.id }
            );
        }

        const endTime = Date.now() + durationMs;
        const verificationCode = generateVerificationCode();

        const initialGiveawayData = {
            messageId: 'placeholder',
            channelId: targetChannel.id,
            guildId: interaction.guildId,
            prize: prizeName,
            hostId: interaction.user.id,
            endTime,
            endsAt: endTime,
            winnerCount,
            participants: [],
            verificationCode,
            claimCodes: {},
            isEnded: false,
            ended: false,
            createdAt: new Date().toISOString()
        };

        const embed = createGiveawayEmbed(initialGiveawayData, 'active');
        const row = createGiveawayButtons(false);

        const giveawayMessage = await targetChannel.send({
            content: '🎉 **NEW GIVEAWAY** 🎉',
            embeds: [embed],
            components: [row]
        });

        initialGiveawayData.messageId = giveawayMessage.id;

        const saved = await saveGiveaway(
            interaction.client,
            interaction.guildId,
            initialGiveawayData
        );

        if (!saved) {
            logger.warn(`Failed to save giveaway: ${giveawayMessage.id}`);
        }

        // Send verification details to the staff verification channel.
        try {
            const verificationChannel = await interaction.client.channels.fetch(
                VERIFICATION_CHANNEL_ID
            );

            if (!verificationChannel?.isTextBased()) {
                throw new Error('Verification channel is unavailable or not text-based.');
            }

            await verificationChannel.send({
                embeds: [
                    new EmbedBuilder()
                        .setColor(0x5865F2)
                        .setTitle('🔐 New Giveaway Verification')
                        .setDescription('A new giveaway has been created. Keep this code for checking genuine winner claims.')
                        .addFields(
                            {
                                name: '🎁 Prize',
                                value: prizeName,
                                inline: true
                            },
                            {
                                name: '👤 Created By',
                                value: `<@${interaction.user.id}>`,
                                inline: true
                            },
                            {
                                name: '🔑 Verification Code',
                                value: `\`\`\`${verificationCode}\`\`\``,
                                inline: false
                            },
                            {
                                name: '🆔 Giveaway Message ID',
                                value: giveawayMessage.id,
                                inline: false
                            },
                            {
                                name: '📢 Giveaway Channel',
                                value: `<#${targetChannel.id}>`,
                                inline: true
                            }
                        )
                        .setFooter({ text: 'Escarpment Giveaway Verification' })
                        .setTimestamp()
                ]
            });

            logger.info(`Verification code posted for giveaway ${giveawayMessage.id}`);
        } catch (verificationError) {
            logger.error(
                `Could not post giveaway verification code: ${verificationError.message}`
            );
        }

        try {
            await logEvent({
                client: interaction.client,
                guildId: interaction.guildId,
                eventType: EVENT_TYPES.GIVEAWAY_CREATE,
                data: {
                    description: `Giveaway created: ${prizeName}`,
                    channelId: targetChannel.id,
                    userId: interaction.user.id,
                    fields: [
                        { name: 'Prize', value: prizeName, inline: true },
                        { name: 'Winners', value: winnerCount.toString(), inline: true },
                        { name: 'Duration', value: durationString, inline: true },
                        { name: 'Channel', value: targetChannel.toString(), inline: true }
                    ]
                }
            });
        } catch (logError) {
            logger.debug('Error logging giveaway creation event:', logError);
        }

        logger.info(`Giveaway created successfully: ${giveawayMessage.id}`);

        return InteractionHelper.safeReply(interaction, {
            embeds: [
                successEmbed(
                    'Giveaway Started! 🎉',
                    `A new giveaway for **${prizeName}** has been started in ${targetChannel} and will end in **${durationString}**.`
                )
            ],
            flags: MessageFlags.Ephemeral
        });
    }
};
