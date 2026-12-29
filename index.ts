import {
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  Partials,
  PermissionFlagsBits,
  inlineCode,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type Message,
  type MessageReaction,
  type User,
  type GuildMember,
  type PartialMessageReaction,
  type PartialUser,
} from "discord.js";

// Unicode emoji for thumbs up and thumbs down
const THUMBS_UP = "👍";
const THUMBS_DOWN = "👎";
// Unicode emoji for question mark and green checkmark
const QUESTION_MARK = "❓";
const GREEN_CHECKMARK = "✅";
import { askFAQ, formatCost, type FAQResult, getAvailableModels, getCurrentModel, setCurrentModel, type ModelInfo } from "./kilo";
import { MAX_QUESTION_LENGTH, RequestLimiter } from "./limits";
import { getSupportedVersions, formatSupportedVersions } from "./versions";

// Channel name to listen for direct questions
const SUPPORT_CHANNEL_NAME = "🤖support-bot";

// Channel name for developer-triggered questions via reaction
const SUPPORT_REACTION_CHANNEL_NAME = "🛠️support";

// Role name that should be ignored in conversations
const DEVELOPER_ROLE_NAME = "Developer";

// Track messages being processed to prevent duplicate responses
const processingMessages = new Set<string>();

// Limits how often users can trigger billed AI requests
const requestLimiter = new RequestLimiter();
const LIMIT_MESSAGES = {
  cooldown: "⏳ Please wait a few seconds before asking another question.",
  busy: "⏳ I'm answering a lot of questions right now. Please try again in a moment.",
};

// Permissions needed to use /model (also set as the command's default in deploy-commands.ts)
const MODEL_COMMAND_PERMISSIONS =
  PermissionFlagsBits.BanMembers | PermissionFlagsBits.KickMembers;

// Sends an error notice. The notice can fail too (e.g. the question was deleted or
// the interaction expired), and there is nothing left to do then but log it.
async function sendNotice(send: () => Promise<unknown>): Promise<void> {
  try {
    await send();
  } catch (error) {
    console.error("Could not send notice:", error);
  }
}

// Wrap URLs in inline code to suppress Discord embeds, but preserve channel mentions
function suppressEmbeds(text: string): string {
  // First, temporarily replace channel mentions with placeholders
  const channelMentions: string[] = [];
  const textWithPlaceholders = text.replace(/<#(\d+)>/g, (match) => {
    channelMentions.push(match);
    return `__CHANNEL_MENTION_${channelMentions.length - 1}__`;
  });

  // Suppress embeds for URLs not already inside inline code
  const suppressedText = textWithPlaceholders.replace(/(?<!`)(https?:\/\/[^\s<>`]+)/g, (url) => inlineCode(url));

  // Restore channel mentions
  return suppressedText.replace(/__CHANNEL_MENTION_(\d+)__/g, (_, index) => channelMentions[parseInt(index)] ?? "");
}

// Format the cost footer for Discord messages
function formatCostFooter(result: FAQResult): string {
  const costStr = formatCost(result.cost);
  const cachedStr = result.tokens.cached > 0
    ? ` | cached: ${result.tokens.cached}`
    : "";
  return `\n-# powered by Kilo Open Source Sponsorship Program <https://kilo.ai> | 🤖 ${result.model} | ${costStr} | tokens: ${result.tokens.total}${cachedStr}`;
}

// Load FAQ content at startup
const faqContent = await Bun.file("faq.md").text();
console.log("📚 FAQ loaded successfully");

// Discord client setup
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessageReactions,
  ],
  partials: [
    Partials.Message,
    Partials.Reaction,
    Partials.User,
  ],
  // Answers are generated text, so never let them ping anyone but the asker
  allowedMentions: { parse: [], repliedUser: true },
});

// discord.js also reports rejected event handlers here. Without this listener
// a single failed API call would end the process.
client.on(Events.Error, (error) => {
  console.error("Discord client error:", error);
});

// Bot ready event
client.once(Events.ClientReady, (readyClient) => {
  console.log(`✅ Bot is online as ${readyClient.user.tag}`);
  console.log(`📊 Serving ${readyClient.guilds.cache.size} server(s)`);
});

// Handle slash commands
client.on(Events.InteractionCreate, async (interaction) => {
  // Handle autocomplete
  if (interaction.isAutocomplete()) {
    if (interaction.commandName === "model") {
      await handleModelAutocomplete(interaction);
    }
    return;
  }

  if (!interaction.isChatInputCommand()) return;

  const { commandName } = interaction;

  if (commandName === "ask") {
    await handleAskCommand(interaction);
  } else if (commandName === "help") {
    await handleHelpCommand(interaction);
  } else if (commandName === "versions") {
    await handleVersionsCommand(interaction);
  } else if (commandName === "model") {
    await handleModelCommand(interaction);
  }
});

// Check if a message's author has the Developer role
async function hasDeveloperRole(message: Message): Promise<boolean> {
  // message.member only looks in the cache, which is mostly empty after a restart
  let member = message.member;
  if (!member && message.guild && !message.webhookId) {
    try {
      member = await message.guild.members.fetch(message.author.id);
    } catch (error) {
      console.warn("Could not fetch message author:", error);
    }
  }
  return member ? memberHasDeveloperRole(member) : false;
}

// Check if a guild member has the Developer role (for GuildMember)
function memberHasDeveloperRole(member: GuildMember): boolean {
  return member.roles.cache.some(
    (role) => role.name === DEVELOPER_ROLE_NAME
  );
}

// Handle question mark reactions in the support channel
client.on(Events.MessageReactionAdd, async (reaction: MessageReaction | PartialMessageReaction, user: User | PartialUser) => {
  // Ignore bot reactions
  if (user.bot) return;

  // Only handle question mark reactions
  if (reaction.emoji.name !== QUESTION_MARK) return;

  // Fetch partial reactions
  if (reaction.partial) {
    try {
      await reaction.fetch();
    } catch (error) {
      console.error("Could not fetch reaction:", error);
      return;
    }
  }

  // Fetch partial message if needed
  if (reaction.message.partial) {
    try {
      await reaction.message.fetch();
    } catch (error) {
      console.error("Could not fetch message:", error);
      return;
    }
  }

  // Check if we're in a guild
  if (!reaction.message.guild) return;

  // Check if the channel is the support channel
  const channel = reaction.message.channel;
  if (!("name" in channel) || channel.name !== SUPPORT_REACTION_CHANNEL_NAME) return;

  // The bot's own checkmark means this message has already been answered
  if (reaction.message.reactions.cache.get(GREEN_CHECKMARK)?.me) return;

  // Check if the user who reacted has the Developer role
  let member;
  try {
    member = await reaction.message.guild.members.fetch(user.id);
  } catch (error) {
    console.error("Could not fetch guild member:", error);
    return;
  }
  if (!memberHasDeveloperRole(member)) return;

  // Get the message content as the question
  const question = reaction.message.content?.trim();
  if (!question) return;

  // Answer the question. Unless that worked, leave the question mark in place
  // so the message doesn't look handled.
  const answered = await handleChannelQuestion(reaction.message as Message, question, {
    skipCooldown: true,
  });
  if (!answered) return;

  // Remove the question mark reaction and add a green checkmark
  try {
    await reaction.users.remove(user.id);
  } catch (error) {
    // This fails if bot lacks "Manage Messages" permission - non-critical
    console.warn("Could not remove reaction (bot may lack 'Manage Messages' permission):", error);
  }
  
  try {
    await reaction.message.react(GREEN_CHECKMARK);
  } catch (error) {
    console.error("Could not add checkmark reaction:", error);
  }
});

// Handle direct messages in the support channel
client.on(Events.MessageCreate, async (message) => {
  // Ignore bot messages
  if (message.author.bot) return;

  // Only respond in the support channel
  const channel = message.channel;
  if (!("name" in channel) || channel.name !== SUPPORT_CHANNEL_NAME) return;

  // Ignore empty messages or messages that are just attachments
  const question = message.content.trim();
  if (!question) return;

  // If this is a reply, check for Developer role involvement
  if (message.reference?.messageId) {
    // If a Developer replies to a user message, don't respond (Developer is handling it)
    if (await hasDeveloperRole(message)) return;

    try {
      const referencedMessage = await message.channel.messages.fetch(
        message.reference.messageId
      );
      // If a user replies to a Developer message, don't respond (Developer is handling it)
      if (await hasDeveloperRole(referencedMessage)) return;
    } catch {
      // If we can't fetch the referenced message, continue normally
    }
  }

  await handleChannelQuestion(message, question);
});

// Adds the rating reactions to a delivered answer. Reactions are best-effort:
// if the bot lacks the "Add Reactions" permission (or is rate limited), the
// failure is logged but swallowed so it cannot fall through to the answer
// error handlers, which would otherwise overwrite or duplicate a correct answer.
async function addRatingReactions(message: Message): Promise<void> {
  try {
    await message.react(THUMBS_UP);
    await message.react(THUMBS_DOWN);
  } catch (error) {
    console.error("Failed to add rating reactions:", error);
  }
}

// Returns whether an answer was delivered
async function handleChannelQuestion(
  message: Message,
  question: string,
  options: { skipCooldown?: boolean } = {}
): Promise<boolean> {
  // Prevent duplicate processing of the same message
  if (processingMessages.has(message.id)) {
    return false;
  }

  const limit = requestLimiter.tryAcquire(message.author.id, options);
  if (!limit.allowed) {
    // Don't answer every rejected message, or one user could make the bot flood the channel
    if (limit.notify || options.skipCooldown) {
      await sendNotice(() => message.reply(LIMIT_MESSAGES[limit.reason]));
    }
    return false;
  }
  processingMessages.add(message.id);
  let answered = false;

  try {
    // Show typing indicator while processing
    if ("sendTyping" in message.channel) {
      await message.channel.sendTyping();
    }

    // Use channel ID + user ID for conversation context
    const conversationId = `${message.channelId}-${message.author.id}`;
    const result = await askFAQ(
      faqContent,
      question.slice(0, MAX_QUESTION_LENGTH),
      conversationId
    );
    const footer = formatCostFooter(result);
    const truncationMarker = "...\n\n*(Response truncated)*";
    const answerBudget = 1900 - footer.length - truncationMarker.length;
    const answer = suppressEmbeds(result.answer);
    const truncatedAnswer = answer.length > answerBudget
      ? answer.substring(0, answerBudget) + truncationMarker
      : answer;
    const response = truncatedAnswer + footer;

    let replyMessage: Message;
    replyMessage = await message.reply(response);
    answered = true;

    // Add thumbs up and thumbs down reactions for rating. Reactions are
    // non-critical: a failure here (e.g. missing "Add Reactions" permission)
    // must not fall through to the catch below and post a second, misleading
    // error message after the answer was already delivered.
    await addRatingReactions(replyMessage);
  } catch (error) {
    console.error("Error handling channel question:", error);
    await sendNotice(() => message.reply(
      "❌ Sorry, I encountered an error while processing your question. Please try again later."
    ));
  } finally {
    limit.release(answered);
    if (answered) {
      // Clean up after processing (allow re-processing after 30 seconds)
      setTimeout(() => processingMessages.delete(message.id), 30000);
    } else {
      // Nothing was answered, so allow an immediate retry
      processingMessages.delete(message.id);
    }
  }
  return answered;
}

async function handleAskCommand(interaction: ChatInputCommandInteraction) {
  const question = interaction.options
    .getString("question", true)
    .slice(0, MAX_QUESTION_LENGTH);

  const limit = requestLimiter.tryAcquire(interaction.user.id);
  if (!limit.allowed) {
    await sendNotice(() => interaction.reply({
      content: LIMIT_MESSAGES[limit.reason],
      flags: MessageFlags.Ephemeral,
    }));
    return;
  }
  let answered = false;

  try {
    // Defer reply since AI response may take a moment
    await interaction.deferReply();

    // Use channel ID + user ID for conversation context
    const conversationId = `${interaction.channelId}-${interaction.user.id}`;
    const result = await askFAQ(faqContent, question, conversationId);
    const footer = formatCostFooter(result);
    const truncationMarker = "...\n\n*(Response truncated)*";
    const answerBudget = 1900 - footer.length - truncationMarker.length;
    const answer = suppressEmbeds(result.answer);
    const truncatedAnswer = answer.length > answerBudget
      ? answer.substring(0, answerBudget) + truncationMarker
      : answer;
    const response = truncatedAnswer + footer;

    let replyMessage: Message;
    replyMessage = await interaction.editReply(response);
    answered = true;

    // Add thumbs up and thumbs down reactions for rating. Reactions are
    // non-critical: a failure here (e.g. missing "Add Reactions" permission)
    // must not fall through to the catch below and overwrite the delivered
    // answer with an error message via editReply.
    await addRatingReactions(replyMessage);
  } catch (error) {
    console.error("Error handling ask command:", error);
    await sendNotice(() => interaction.editReply(
      "❌ Sorry, I encountered an error while processing your question. Please try again later."
    ));
  } finally {
    limit.release(answered);
  }
}

async function handleVersionsCommand(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply();

  try {
    const versions = await getSupportedVersions();
    const versionInfo = formatSupportedVersions(versions);

    const message = `# 📦 Supported Jellyfin Versions

${versionInfo}

**Note:** Make sure you're using the correct manifest URL for your Jellyfin version:
- \`https://intro-skipper.org/manifest.json\` (auto-detects your version)`;

    await interaction.editReply(message);
  } catch (error) {
    console.error("Error fetching versions:", error);
    await sendNotice(() => interaction.editReply(
      "❌ Sorry, I couldn't fetch the version information. Please check <https://github.com/intro-skipper/intro-skipper> for the latest requirements."
    ));
  }
}

async function handleHelpCommand(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply();

  const helpMessage = `# Intro Skipper Support Bot 🎬

I'm here to help answer your questions about the Intro Skipper plugin for Jellyfin!

## Commands
- \`/ask <question>\` - Ask me anything about Intro Skipper
- \`/versions\` - Show supported Jellyfin versions
- \`/model\` - View or change the current LLM model
- \`/help\` - Show this help message

## Examples
- \`/ask How do I install Intro Skipper?\`
- \`/ask Why are no intros being detected?\`
- \`/ask What are the system requirements?\`

## Need more help?
- 📖 Wiki: <https://github.com/intro-skipper/intro-skipper/wiki>
- 🐛 Report issues: <https://github.com/intro-skipper/intro-skipper/issues>`;

  await interaction.editReply(helpMessage);
}

async function handleModelCommand(interaction: ChatInputCommandInteraction) {
  // Discord normally enforces this, but only for the command as it was last deployed
  if (!interaction.inGuild() || !interaction.memberPermissions.has(MODEL_COMMAND_PERMISSIONS)) {
    await interaction.reply({
      content: "❌ You don't have permission to use this command.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const newModel = interaction.options.getString("set")?.trim();

  await interaction.deferReply();

  // If no model provided, show current model and available models
  if (!newModel) {
    try {
      const currentModel = getCurrentModel();
      const models = await getCachedModels();

      // Show first 20 models to avoid message length issues
      const displayModels = models.slice(0, 20);
      const modelList = displayModels
        .map((m) => {
          const current = m.id === currentModel ? " ✅" : "";
          return `- \`${m.id}\`${current}`;
        })
        .join("\n");

      const moreInfo = models.length > 20
        ? `\n\n*...and ${models.length - 20} more models available*`
        : "";

      const message = `# 🤖 LLM Model Configuration

**Current model:** \`${currentModel}\`

## Available Models
${modelList}${moreInfo}

Use \`/model set:<model_id>\` to change the model.`;

      await interaction.editReply(message);
    } catch (error) {
      console.error("Error fetching models:", error);
      await sendNotice(() => interaction.editReply(
        `**Current model:** \`${getCurrentModel()}\`\n\n❌ Could not fetch available models from API.`
      ));
    }
    return;
  }

  // Autocomplete only suggests values, so check what was actually entered
  let models: ModelInfo[];
  try {
    models = await getCachedModels();
  } catch (error) {
    console.error("Error fetching models:", error);
    await sendNotice(() => interaction.editReply(
      "❌ Could not check that model against the available models, so nothing was changed. Please try again later."
    ));
    return;
  }
  if (!models.some((m) => m.id === newModel)) {
    await interaction.editReply(
      "❌ That model isn't available, so nothing was changed. Pick one of the suggestions shown while typing."
    );
    return;
  }

  // Set new model
  const persisted = setCurrentModel(newModel);
  const warning = persisted
    ? ""
    : "\n⚠️ The change could not be saved, so it will be lost when the bot restarts.";
  await interaction.editReply(`✅ Model changed to: \`${newModel}\`${warning}`);
}

// Cache for models to avoid repeated API calls
let cachedModels: ModelInfo[] | null = null;
let modelsCacheTime = 0;
const MODELS_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

async function getCachedModels(): Promise<ModelInfo[]> {
  if (!cachedModels || Date.now() - modelsCacheTime > MODELS_CACHE_TTL) {
    cachedModels = await getAvailableModels();
    modelsCacheTime = Date.now();
  }
  return cachedModels;
}

async function handleModelAutocomplete(interaction: AutocompleteInteraction) {
  const focusedOption = interaction.options.getFocused(true);
  
  if (focusedOption.name !== "set") {
    await interaction.respond([]);
    return;
  }

  try {
    const models = await getCachedModels();

    // Filter models based on user input
    const query = focusedOption.value.toLowerCase();
    const filtered = models
      .filter((m) => m.id.toLowerCase().includes(query))
      .slice(0, 25) // Discord limits to 25 choices
      .map((m) => ({
        name: m.name.length > 100 ? m.id : m.name, // Discord name limit
        value: m.id,
      }));

    await interaction.respond(filtered);
  } catch (error) {
    console.error("Error in model autocomplete:", error);
    await sendNotice(() => interaction.respond([]));
  }
}

// Login
const token = process.env.DISCORD_TOKEN;
if (!token) {
  console.error("❌ DISCORD_TOKEN is not set in environment variables");
  console.error("Create a .env file based on .env.example");
  process.exit(1);
}

client.login(token);
