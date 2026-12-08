/**
 * @format
 */

import 'react-native-get-random-values'
import 'text-encoding'
import { Buffer } from 'buffer'
import { AppRegistry } from 'react-native'
import App from './src/App'
import { name as appName } from './app.json'

global.Buffer = Buffer

AppRegistry.registerComponent(appName, () => App)
