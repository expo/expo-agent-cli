import { useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';

export default function CoversScreen() {
  const [answer, setAnswer] = useState('none');
  const [broken, setBroken] = useState(false);
  if (broken) {
    throw new Error('Covers screen render failed');
  }
  const openAlert = () =>
    Alert.alert('Delete parcel?', 'You cannot undo this.', [
      { text: 'NO', onPress: () => setAnswer('NO') },
      { text: 'YES', onPress: () => setAnswer('YES') },
    ]);
  return (
    <View style={styles.container}>
      <Text testID="alert-answer">Answer: {answer}</Text>
      <Pressable testID="open-alert" onPress={openAlert}>
        <Text>Open a native alert</Text>
      </Pressable>
      <Pressable testID="break-render" onPress={() => setBroken(true)}>
        <Text>Throw in the next render</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    gap: 16,
    backgroundColor: '#fff',
    alignItems: 'center',
    justifyContent: 'center',
  },
});
