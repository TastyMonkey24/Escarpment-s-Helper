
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
    selectWinners,
    createGiveawayEmbed,
    createGiveawayButtons
} from '../../services/giveawayService.js';

import { sendGiveawayWinnerCodes } from '../../utils/giveawayClaims.js';
import { logEvent, EVENT_TYPES } from '../../services/loggingService.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';

export default {
    data: new SlashCommandBuilder()
        .setName('greroll')
        .setDescription('Rerolls the winner(s) for an ended giveaway.')
        .addStringOption(option =>
            option
                .setName('messageid')
                .setDescription('The message ID of the ended giveaway.')
                .setRequired(true)
        )
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

    async execute(interaction) {
        await InteractionHelper.safeDefer(interaction, {
            flags: MessageFlags.Ephemeral
        });

        if (!interaction.inGuild()) {
            throw new TitanBotError(
                'Giveaway command used outside a server',
                ErrorTypes.VALIDATION,
                'This command can only be used in a server.'
            );
        }

        if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
            throw new TitanBotError(
                'Missing Manage Server permission',
                ErrorTypes.PERMISSION,
                "You need the 'Manage Server' permission to reroll a giveaway."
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
                'No giveaway was found with that message ID.'
            );
        }

        if (!giveaway.ended && !giveaway.isEnded) {
            throw new TitanBotError(
                'Giveaway is still active',
                ErrorTypes.VALIDATION,
                'This giveaway is still active. Use `/gend` to end it first.'
            );
        }

        const participants = Array.isArray(giveaway.participants)
            ? [...new Set(giveaway.participants)]
            : [];

        const previousWinners = Array.isArray(giveaway.winnerIds)
            ? giveaway.winnerIds
            : [];

        const eligibleParticipants = participants.filter(
            userId => !previousWinners.includes(userId)
        );

        if (eligibleParticipants.length === 0) {
            throw new TitanBotError(
                'No eligible participants',
                ErrorTypes.VALIDATION,
                'There are no remaining participants who have not already won.'
            );
        }

        const winnerCount = Math.max(
            1,
            Number(giveaway.winnerCount) || 1
        );

        const newWinners = selectWinners(
            eligibleParticipants,
            Math.min(winnerCount, eligibleParticipants.length)
        );

        if (newWinners.length === 0) {
            throw new TitanBotError(
                'No new winners selected',
                ErrorTypes.UNKNOWN,
                'No new winners could be selected.'
            );
        }

        const updatedGiveaway = {
            ...giveaway,
            ended: true,
            isEnded: true,
            winnerIds: newWinners,
            claimCodes: {
                ...(giveaway.claimCodes || {})
            },
            rerolledAt: new Date().toISOString(),
            rerolledBy: interaction.user.id
        };

        // Invalidate the previous winners' claim codes.
        for (const previousWinnerId of previousWinners) {
            const oldClaim = updatedGiveaway.claimCodes[previousWinnerId];

            if (oldClaim && typeof oldClaim === 'object') {
                oldClaim.invalidated = true;
            }
        }

        const saved = await saveGiveaway(
            interaction.client,
            interaction.guildId,
            updatedGiveaway
        );

        if (!saved) {
            throw new TitanBotError(
                'Could not save rerolled giveaway',
                ErrorTypes.UNKNOWN,
                'The new winners could not be saved. Please try again.'
            );
        }

        // Send claim codes to the new winners.
        const dmResults = await sendGiveawayWinnerCodes(
            interaction.client,
            interaction.guildId,
            updatedGiveaway,
            newWinners
        );

        await saveGiveaway(
            interaction.client,
            interaction.guildId,
            updatedGiveaway
        );

        logger.info(
            `Giveaway reroll results: ${dmResults.join(' | ')}`
        );

        const channel = await interaction.client.channels
            .fetch(giveaway.channelId)
            .catch(() => null);

        if (!channel || !channel.isTextBased() || !channel.messages) {
            return InteractionHelper.safeReply(interaction, {
                embeds: [
                    successEmbed(
                        'Reroll Complete',
                        `Selected ${newWinners.length} new winner(s), but I could not access the original giveaway channel to update the announcement.`
                    )
                ],
                flags: MessageFlags.Ephemeral
            });
        }

        const giveawayMessage = await channel.messages
            .fetch(messageId)
            .catch(() => null);

        if (giveawayMessage) {
            await giveawayMessage.edit({
                content: '🔄 **GIVEAWAY REROLLED** 🔄',
                embeds: [
                    createGiveawayEmbed(
                        updatedGiveaway,
                        'reroll',
                        newWinners
                    )
                ],
                components: [createGiveawayButtons(true)]
            });
        }

        const winnerMentions = newWinners
            .map(userId => `<@${userId}>`)
            .join(', ');

        const announcement =
            `🔄 **GIVEAWAY REROLLED** 🔄\n` +
            `🎉 Congratulations ${winnerMentions}!\n` +
            `You won **${giveaway.prize || 'Mystery Prize!'}**!\n` +
            '📩 Check your DMs for your claim code and ticket instructions.';

        let pingMessage = null;

        if (giveaway.winnerPingMessageId) {
            pingMessage = await channel.messages
                .fetch(giveaway.winnerPingMessageId)
                .catch(() => null);
        }

        if (pingMessage) {
            await pingMessage.edit({ content: announcement });
        } else {
            pingMessage = await channel.send({
                content: announcement
            });

            updatedGiveaway.winnerPingMessageId = pingMessage.id;

            await saveGiveaway(
                interaction.client,
                interaction.guildId,
                updatedGiveaway
            );
        }

        try {
            await logEvent({
                client: interaction.client,
                guildId: interaction.guildId,
                eventType: EVENT_TYPES.GIVEAWAY_REROLL,
                data: {
                    description: `Giveaway rerolled: ${giveaway.prize || 'Mystery Prize!'}`,
                    channelId: giveaway.channelId,
                    userId: interaction.user.id,
                    fields: [
                        {
                            name: '🎁 Prize',
                            value: giveaway.prize || 'Mystery Prize!',
                            inline: true
                        },
                        {
                            name: '🏆 New Winners',
                            value: winnerMentions,
                            inline: false
                        },
                        {
                            name: '👥 Total Entries',
                            value: String(participants.length),
                            inline: true
                        },
                        {
                            name: '📩 Claim Code DMs',
                            value: dmResults.length
                                ? dmResults.map(result => `• ${result}`).join('\n').slice(0, 1024)
                                : 'No DM results available.',
                            inline: false
                        }
                    ]
                }
            });
        } catch (error) {
            logger.debug('Could not log giveaway reroll:', error);
        }

        logger.info(
            `Giveaway ${messageId} rerolled by ${interaction.user.id}`
        );

        return InteractionHelper.safeReply(interaction, {
            embeds: [
                successEmbed(
                    'Reroll Successful! 🎉',
                    `Selected **${newWinners.length}** new winner(s) for **${giveaway.prize || 'Mystery Prize!'}**. Their claim codes have been processed.`
                )
            ],
            flags: MessageFlags.Ephemeral
        });
    }
};
