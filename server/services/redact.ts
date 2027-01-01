export function redactor(secrets: (string | undefined)[]) {
  const values = [...new Set(secrets.filter((value): value is string => Boolean(value && value.length >= 6)))].sort((a,b) => b.length-a.length)
  return (text: string) => {
    for (const value of values) text = text.replaceAll(value, '[redacted]')
    return text.replace(/(Bearer |--admin-key\s+|(?:password|secret|token|admin_key)=)[^\s&]+/gi, '$1[redacted]')
      .replace(/(postgres(?:ql)?:\/\/[^:@\s]+:)[^@\s]+@/gi, '$1[redacted]@')
  }
}
