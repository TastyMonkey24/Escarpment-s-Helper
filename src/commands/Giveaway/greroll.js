
import { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } from 'discord.js';
import { randomBytes } from 'node:crypto';
import { successEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';
import { TitanBotError, ErrorTypes } from '../../utils/errorHandler.js';
import { getGuildGiveaways, saveGiveaway } from '../../utils/giveaways.js';
import {
    selectWinners,
    createGiveawayEmbed,
    createGiveawayButtons
} from '../../services/giveawayService.js';
import { logEvent, EVENT_TYPES } from '../../services/loggingService.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';

function generateClaimCode() {
    return `ESC-${randomBytes(4).toString('hex').toUpperCase()}`;
}

async function sendWinnerDM(client, guild, giveaway, winnerId, claimCode) {
    try {
        const winner = await client.users.fetch(winnerId);

        await winner.send({
            embeds: [{
                color: 0x5865F2,
                title: '🎉 Congratulations! You Won!',
                description: `You have been selected as a new winner in **${guild.name}**!`,
                fields: [
                    {
                        name: '🎁 Prize',
                        value: giveaway.prize || 'Mystery Prize!'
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

        logger.info(`Reroll claim DM sent to winner ${winnerId}`);
        return true;
    } catch (error) {
        logger.warn(`Could not DM reroll winner ${winnerId}:`, error.message);
        return false;
    }
}

export default {
    data: new SlashCommandBuilder()
        .setName("greroll")
        .setDescription("Rerolls the winner(s) for an ended giveaway.")
        .addStringOption(option =>
            option
                .setName("messageid")
                .setDescription("The message ID of the ended giveaway.")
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
                "You need the 'Manage Server' permission to reroll a giveaway.",
                { userId: interaction.user.id, guildId: interaction.guildId }
            );
        }

        const messageId = interaction.options.getString("messageid");

        if (!messageId || !/^\d+$/.test(messageId)) {
            throw new TitanBotError(
                'Invalid message ID format',
                ErrorTypes.VALIDATION,
                'Please provide a valid message ID.',
                { providedId: messageId }
            );
        }

        const giveaways = await getGuildGiveaways(
            interaction.client,
            interaction.guildId
        );

        const giveaway = giveaways.find(g => g.messageId === messageId);

        if (!giveaway) {
            throw new TitanBotError(
                `Giveaway not found: ${messageId}`,
                ErrorTypes.VALIDATION,
                'No giveaway was found with that message ID in the database.',
                { messageId, guildId: interaction.guildId }
            );
        }

        if (!giveaway.isEnded && !giveaway.ended) {
            throw new TitanBotError(
                `Giveaway still active: ${messageId}`,
                ErrorTypes.VALIDATION,
                'This giveaway is still active. Please use `/gend` to end it first.',
                { messageId, status: 'active' }
            );
        }

        const participants = giveaway.participants || [];

        if (participants.length < giveaway.winnerCount) {
            throw new TitanBotError(
                'Insufficient participants for reroll',
                ErrorTypes.VALIDATION,
                'Not enough entries to pick the required number of winners.',
                { participantsCount: participants.length }
            );
        }

        const newWinners = selectWinners(
            participants.filter(id => !giveaway.winnerIds?.includes(id)),
            giveaway.winnerCount
        );

        if (newWinners.length === 0) {
            throw new TitanBotError(
                'No eligible reroll winners',
                ErrorTypes.VALIDATION,
                'There are no remaining eligible participants to reroll.'
            );
        }

        const updatedGiveaway = {
            ...giveaway,
            winnerIds: newWinners,
            claimCodes: {
                ...(giveaway.claimCodes || {})
            },
            rerolledAt: new Date().toISOString(),
            rerolledBy: interaction.user.id
        };

        // Invalidate previous winners' claim codes.
        for (const [userId, claim] of Object.entries(updatedGiveaway.claimCodes)) {
            if (claim && typeof claim === 'object') {
                claim.claimed = true;
                claim.invalidated = true;
            }
        }

        // Generate new claim codes.
        for (const winnerId of newWinners) {
            updatedGiveaway.claimCodes[winnerId] = {
                code: generateClaimCode(),
                claimed: false,
                invalidated: false,
                createdAt: new Date().toISOString()
            };
        }

        const channel = await interaction.client.channels.fetch(
            giveaway.channelId
        ).catch(err => {
            logger.warn(`Could not fetch channel ${giveaway.channelId}:`, err.message);
            return null;
        });

        // Save winners and codes even if the original channel is unavailable.
        await saveGiveaway(
            interaction.client,
            interaction.guildId,
            updatedGiveaway
        );

        const winnerMentions = newWinners
            .map(id => `<@${id}>`)
            .join(", ");

        // Send the new winner DMs.
        const dmResults = [];

        for (const winnerId of newWinners) {
            const claimCode = updatedGiveaway.claimCodes[winnerId].code;

            const sent = await sendWinnerDM(
                interaction.client,
                interaction.guild,
                updatedGiveaway,
                winnerId,
                claimCode
            );

            dmResults.push(`${winnerId}: ${sent ? 'DM sent' : 'DM failed'}`);
        }

        if (!channel || !channel.isTextBased()) {
            return InteractionHelper.safeReply(interaction, {
                embeds: [
                    successEmbed(
                        "Reroll Complete",
                        `Selected ${newWinners.length} new winner(s) and generated claim codes. Could not find the giveaway channel to announce them.`
                    )
                ],
                flags: MessageFlags.Ephemeral
            });
        }

        const message = await channel.messages.fetch(messageId).catch(() => null);

        if (message) {
            const newEmbed = createGiveawayEmbed(
                updatedGiveaway,
                "reroll",
                newWinners
            );

            const newRow = createGiveawayButtons(true);

            await message.edit({
                content: "🔄 **GIVEAWAY REROLLED** 🔄",
                embeds: [newEmbed],
                components: [newRow]
            });
        }

        const announcement =
            `🔄 **GIVEAWAY REROLLED** 🔄\n` +
            `🎉 CONGRATULATIONS ${winnerMentions}!\n` +
            `You are the new winner(s) of **${giveaway.prize}**!\n` +
            `📩 Check your DMs for your unique claim code and ticket instructions.`;

        const existingPingMsg = giveaway.winnerPingMessageId
            ? await channel.messages.fetch(giveaway.winnerPingMessageId).catch(() => null)
            : null;

        if (existingPingMsg) {
            await existingPingMsg.edit({
                content: announcement
            });
        } else {
            const newPingMsg = await channel.send({
                content: announcement
            });

            updatedGiveaway.winnerPingMessageId = newPingMsg.id;
            await saveGiveaway(
                interaction.client,
                interaction.guildId,
                updatedGiveaway
            );
        }

        logger.info(
            `Giveaway successfully rerolled: ${messageId} with ${newWinners.length} new winners`
        );

        try {
            await logEvent({
                client: interaction.client,
                guildId: interaction.guildId,
                eventType: EVENT_TYPES.GIVEAWAY_REROLL,
                data: {
                    description: `Giveaway rerolled: ${giveaway.prize}`,
                    channelId: giveaway.channelId,
                    userId: interaction.user.id,
                    fields: [
                        {
                            name: 'Prize',
                            value: giveaway.prize || 'Mystery Prize!',
                            inline: true
                        },
                        {
                            name: 'New Winners',
                            value: winnerMentions,
                            inline: false
                        },
                        {
                            name: 'Total Entries',
                            value: participants.length.toString(),
                            inline: true
                        },
                        {
                            name: 'DM Results',
                            value: dmResults.map(r => `• ${r}`).join('\n'),
                            inline: false
                        }
                    ]
                }
            });
        } catch (logError) {
            logger.debug('Error logging giveaway reroll event:', logError);
        }

        return InteractionHelper.safeReply(interaction, {
            embeds: [
                successEmbed(
                    "Reroll Successful ✅",
                    `Successfully rerolled the giveaway for **${giveaway.prize}** in ${channel}. Selected ${newWinners.length} new winner(s).`
                )
            ],
            flags: MessageFlags.Ephemeral
        });
    }
};
