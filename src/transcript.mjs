const historyPrefix = 'Continue this conversation using the following client-supplied transcript. Earlier actions are historical.\n';

export function initialPrompt(messages) {
  if (messages.length === 1) return messages;
  const attachments = [];
  const transcript = messages.map((message, messageIndex) => {
    if (!Array.isArray(message.content)) return message;
    return {...message, content: message.content.map((part, partIndex) => {
      if (part.type !== 'image') return part;
      const reference = `Historical image ${attachments.length / 2 + 1}: message ${messageIndex + 1}, role ${message.role}, content block ${partIndex + 1}.`;
      attachments.push({type: 'text', text: reference}, part);
      return {type: 'text', text: `[${reference} Original image attached below.]`};
    })};
  });
  const text = historyPrefix + JSON.stringify(transcript);
  return [{role: 'user', content: attachments.length
    ? [{type: 'text', text}, ...attachments] : text}];
}
