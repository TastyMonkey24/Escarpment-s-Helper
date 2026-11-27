
import { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } from 'discord.js';
import { randomBytes } from 'node:crypto';
import { errorEmbed, successEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';
import { TitanBotError, ErrorTypes } from '../../utils/errorHandler.js';
import { getGuildGiveaways, saveGiveaway } from '../../utils/giveaways.js';
import {
    endGiveaway as endGiveawayService,
    createGiveawayEmbed,
    createGiveawayButtons
} from '../../services/giveawayService.js';
import { logEvent, EVENT_TYPES } from '../../services/loggingService.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';

function generateClaimCode() {
    return `ESC-${randomBytes(4).toString('hex').toUpperCase()}`;
}

export default {
    data: new SlashCommandBuilder()
        .setName("gend")
        .setDescription("Ends an active giveaway immediately and picks the winner(s).")
        .addStringOption(option =>
            option
                .setName("messageid")
                .setDescription("The message ID of the giveaway to end.")
                .setRequired(true)
        )
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

    async execute(interaction) {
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
                "You need the 'Manage Server' permission to end a giveaway.",
                { userId: interaction.user.id, guildId: interaction.guildId }
            );
        }

        logger.info(`Giveaway end initiated by ${interaction.user.tag} in guild ${interaction.guildId}`);

        const messageId = interaction.options.getString("messageid");

        if (!messageId || !/^\d+$/.test(messageId)) {
            throw new TitanBotError(
                'Invalid message ID format',
                ErrorTypes.VALIDATION,
                'Please provide a valid message ID.',
                { providedId: messageId }
            );
        }

        const giveaways = await getGuildGiveaways(interaction.client, interaction.guildId);
        const giveaway = giveaways.find(g => g.messageId === messageId);

        if (!giveaway) {
            throw new TitanBotError(
                `Giveaway not found: ${messageId}`,
                ErrorTypes.VALIDATION,
                "No giveaway was found with that message ID in the database.",
                { messageId, guildId: interaction.guildId }
            );
        }

        const endResult = await endGiveawayService(
            interaction.client,
            giveaway,
            interaction.guildId,
            interaction.user.id
        );

        const updatedGiveaway = endResult.giveaway;
        const winners = endResult.winners;

        const channel = await interaction.client.channels.fetch(
            updatedGiveaway.channelId
        ).catch(err => {
            logger.warn(`Could not fetch channel ${updatedGiveaway.channelId}:`, err.message);
            return null;
        });

        if (!channel || !channel.isTextBased()) {
            throw new TitanBotError(
                `Channel not found: ${updatedGiveaway.channelId}`,
                ErrorTypes.VALIDATION,
                "Could not find the channel where the giveaway was hosted.",
                { channelId: updatedGiveaway.channelId, messageId }
            );
        }

        const message = await channel.messages.fetch(messageId).catch(err => {
            logger.warn(`Could not fetch message ${messageId}:`, err.message);
            return null;
        });

        if (!message) {
            throw new TitanBotError(
                `Message not found: ${messageId}`,
                ErrorTypes.VALIDATION,
                "Could not find the giveaway message.",
                { messageId, channelId: updatedGiveaway.channelId }
            );
        }

        await saveGiveaway(interaction.client, interaction.guildId, updatedGiveaway);

        const newEmbed = createGiveawayEmbed(updatedGiveaway, "ended", winners);
        const newRow = createGiveawayButtons(true);

        await message.edit({
            content: "🎉 **GIVEAWAY ENDED** 🎉",
            embeds: [newEmbed],
            components: [newRow],
        });

        if (winners.length > 0) {
            const winnerMentions = winners.map(id => `<@${id}>`).join(", ");

            // Generate a separate claim code for every winner.
            updatedGiveaway.claimCodes ??= {};

            const claimResults = [];

            for (const winnerId of winners) {
                const claimCode = generateClaimCode();

                updatedGiveaway.claimCodes[winnerId] = {
                    code: claimCode,
                    claimed: false,
                    createdAt: new Date().toISOString()
                };

                try {
                    const winner = await interaction.client.users.fetch(winnerId);

                    await winner.send({
                        embeds: [{
                            color: 0x5865F2,
                            title: '🎉 Congratulations! You Won!',
                            description:
                                `You won a giveaway in **${interaction.guild.name}**!`,
                            fields: [
                                {
                                    name: '🎁 Prize',
                                    value: updatedGiveaway.prize || 'Mystery Prize!'
                                },
                                {
                                    name: '🔐 Your Claim Code',
                                    value: `\`\`\`${claimCode}\`\`\``
                                },
                                {
                                    name: '📩 How to Claim',
                                    value:
                                        '1. Open our Discord server.\n' +
                                        '2. Open a ticket using the ticket system.\n' +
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

                    claimResults.push(`${winnerId}: DM sent`);
                    logger.info(`Giveaway claim DM sent to winner ${winnerId}`);
                } catch (dmError) {
                    claimResults.push(`${winnerId}: DM failed`);
                    logger.warn(`Could not DM giveaway winner ${winnerId}:`, dmError.message);
                }
            }

            // Save codes so they can be checked later.
            await saveGiveaway(
                interaction.client,
                interaction.guildId,
                updatedGiveaway
            );

            const winnerPingMsg = await channel.send({
                content:
                    `🎉 CONGRATULATIONS ${winnerMentions}!\n` +
                    `You won the **${updatedGiveaway.prize}** giveaway!\n` +
                    `📩 Check your DMs for your unique claim code and ticket instructions.`
            });

            updatedGiveaway.winnerPingMessageId = winnerPingMsg.id;

            await saveGiveaway(
                interaction.client,
                interaction.guildId,
                updatedGiveaway
            );

            logger.info(`Giveaway ended with ${winners.length} winner(s): ${messageId}`);

            try {
                await logEvent({
                    client: interaction.client,
                    guildId: interaction.guildId,
                    eventType: EVENT_TYPES.GIVEAWAY_WINNER,
                    data: {
                        description: `Giveaway ended with ${winners.length} winner(s)`,
                        channelId: channel.id,
                        userId: interaction.user.id,
                        fields: [
                            {
                                name: 'Prize',
                                value: updatedGiveaway.prize || 'Mystery Prize!',
                                inline: true
                            },
                            {
                                name: 'Winners',
                                value: winnerMentions,
                                inline: false
                            },
                            {
                                name: 'Entries',
                                value: endResult.participantCount.toString(),
                                inline: true
                            },
                            {
                                name: 'DM Results',
                                value: claimResults.map(r => `• ${r}`).join('\n'),
                                inline: false
                            }
                        ]
                    }
                });
            } catch (logError) {
                logger.debug('Error logging giveaway winner event:', logError);
            }
        } else {
            await channel.send({
                content: `The giveaway for **${updatedGiveaway.prize}** has ended with no valid entries.`
            });

            logger.info(`Giveaway ended with no winners: ${messageId}`);
        }

        logger.info(`Giveaway successfully ended by ${interaction.user.tag}: ${messageId}`);

        return InteractionHelper.safeReply(interaction, {
            embeds: [
                successEmbed(
                    "Giveaway Ended ✅",
                    `Successfully ended the giveaway for **${updatedGiveaway.prize}** in ${channel}. Selected ${winners.length} winner(s) from ${endResult.participantCount} entries.`
                )
            ],
            flags: MessageFlags.Ephemeral
        });
    },
};
