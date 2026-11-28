
import {
    SlashCommandBuilder,
    PermissionFlagsBits,
    MessageFlags
} from 'discord.js';

import { successEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';
import { TitanBotError, ErrorTypes } from '../../utils/errorHandler.js';
import { getGuildGiveaways, saveGiveaway } from '../../utils/giveaways.js';

import {
    endGiveaway as endGiveawayService,
    createGiveawayEmbed,
    createGiveawayButtons
} from '../../services/giveawayService.js';

import { sendGiveawayWinnerCodes } from '../../utils/giveawayClaims.js';
import { logEvent, EVENT_TYPES } from '../../services/loggingService.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';

export default {
    data: new SlashCommandBuilder()
        .setName('gend')
        .setDescription('Ends an active giveaway immediately and picks the winner(s).')
        .addStringOption(option =>
            option
                .setName('messageid')
                .setDescription('The message ID of the giveaway to end.')
                .setRequired(true)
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
                'This command can only be used in a server.'
            );
        }

        if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
            throw new TitanBotError(
                'User lacks ManageGuild permission',
                ErrorTypes.PERMISSION,
                "You need the 'Manage Server' permission to end a giveaway."
            );
        }

        const messageId = interaction.options.getString('messageid');

        if (!messageId || !/^\d+$/.test(messageId)) {
            throw new TitanBotError(
                'Invalid giveaway message ID',
                ErrorTypes.VALIDATION,
                'Please provide a valid giveaway message ID.'
            );
        }

        const giveaways = await getGuildGiveaways(
            interaction.client,
            interaction.guildId
        );

        const giveaway = giveaways.find(
            item => item.messageId === messageId
        );

        if (!giveaway) {
            throw new TitanBotError(
                'Giveaway not found',
                ErrorTypes.VALIDATION,
                'No giveaway with that message ID was found.'
            );
        }

        if (giveaway.ended || giveaway.isEnded) {
            throw new TitanBotError(
                'Giveaway already ended',
                ErrorTypes.VALIDATION,
                'That giveaway has already ended.'
            );
        }

        const channel = await interaction.client.channels
            .fetch(giveaway.channelId)
            .catch(() => null);

        if (!channel || !channel.isTextBased() || !channel.messages) {
            throw new TitanBotError(
                'Giveaway channel unavailable',
                ErrorTypes.VALIDATION,
                'I could not access the channel containing that giveaway.'
            );
        }

        const message = await channel.messages
            .fetch(messageId)
            .catch(() => null);

        if (!message) {
            throw new TitanBotError(
                'Giveaway message unavailable',
                ErrorTypes.VALIDATION,
                'I could not find the original giveaway message.'
            );
        }

        const result = await endGiveawayService(
            interaction.client,
            giveaway,
            interaction.guildId,
            interaction.user.id
        );

        const updatedGiveaway = {
            ...result.giveaway,
            messageId,
            channelId: giveaway.channelId,
            guildId: interaction.guildId
        };

        const winners = result.winners;

        const saved = await saveGiveaway(
            interaction.client,
            interaction.guildId,
            updatedGiveaway
        );

        if (!saved) {
            throw new TitanBotError(
                'Could not save ended giveaway',
                ErrorTypes.UNKNOWN,
                'The giveaway could not be saved. Please try again.'
            );
        }

        let dmResults = [];

        if (winners.length > 0) {
            dmResults = await sendGiveawayWinnerCodes(
                interaction.client,
                interaction.guildId,
                updatedGiveaway,
                winners
            );

            logger.info(
                `Manual giveaway claim results: ${dmResults.join(' | ')}`
            );

            await saveGiveaway(
                interaction.client,
                interaction.guildId,
                updatedGiveaway
            );
        }

        await message.edit({
            content: '🎉 **GIVEAWAY ENDED** 🎉',
            embeds: [
                createGiveawayEmbed(
                    updatedGiveaway,
                    'ended',
                    winners
                )
            ],
            components: [createGiveawayButtons(true)]
        });

        let announcementMessage = null;

        if (winners.length > 0) {
            const winnerMentions = winners
                .map(id => `<@${id}>`)
                .join(', ');

            announcementMessage = await channel.send({
                content:
                    `🎉 Congratulations ${winnerMentions}!\n` +
                    `You won **${updatedGiveaway.prize || 'Mystery Prize!'}**!\n` +
                    '📩 Check your DMs for your unique claim code and ticket instructions.'
            });

            updatedGiveaway.winnerPingMessageId = announcementMessage.id;

            await saveGiveaway(
                interaction.client,
                interaction.guildId,
                updatedGiveaway
            );
        } else {
            await channel.send({
                content:
                    `The giveaway for **${updatedGiveaway.prize || 'Mystery Prize!'}** ` +
                    'has ended with no valid entries.'
            });
        }

        try {
            await logEvent({
                client: interaction.client,
                guildId: interaction.guildId,
                eventType: EVENT_TYPES.GIVEAWAY_WINNER,
                data: {
                    description: `Giveaway manually ended: ${updatedGiveaway.prize}`,
                    channelId: giveaway.channelId,
                    userId: interaction.user.id,
                    fields: [
                        {
                            name: '🎁 Prize',
                            value: updatedGiveaway.prize || 'Mystery Prize!',
                            inline: true
                        },
                        {
                            name: '🏆 Winners',
                            value: winners.length
                                ? winners.map(id => `<@${id}>`).join(', ')
                                : 'No valid entries',
                            inline: false
                        },
                        {
                            name: '👥 Entries',
                            value: String(result.participantCount),
                            inline: true
                        },
                        ...(dmResults.length ? [{
                            name: '📩 Claim Code DMs',
                            value: dmResults
                                .map(item => `• ${item}`)
                                .join('\n')
                                .slice(0, 1024),
                            inline: false
                        }] : [])
                    ]
                }
            });
        } catch (error) {
            logger.debug('Error logging manually ended giveaway:', error);
        }

        logger.info(
            `Giveaway ${messageId} manually ended by ${interaction.user.id}`
        );

        return InteractionHelper.safeReply(interaction, {
            embeds: [
                successEmbed(
                    'Giveaway Ended! 🎉',
                    winners.length
                        ? `The giveaway for **${updatedGiveaway.prize}** has ended. Selected **${winners.length}** winner(s) and processed their claim-code DMs.`
                        : `The giveaway for **${updatedGiveaway.prize}** has ended with no valid entries.`
                )
            ],
            flags: MessageFlags.Ephemeral
        });
    }
};
